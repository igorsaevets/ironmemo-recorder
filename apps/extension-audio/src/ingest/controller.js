/**
 * controller.js — per-session ingest state machine, run from the Recordings page (an
 * extension tab), never from the service worker (5-minute request cap) and never from the
 * offscreen document (there is one, and it is the recorder). ADR-008.
 *
 * States: idle → session → creating → uploading → finalizing → processing → completed
 *         plus create_unknown | finalize_unknown | paused(reason) | error(reason) | cancelled
 *
 * Preconditions checked here, in this order, with ZERO network before both hold:
 *   1. cloud consent (ironmemo.ingestConsent.v1, version CONSENT_VERSION) — the page shows the
 *      disclosure dialog and calls recordConsent();
 *   2. optional host permission for the API origin — the page calls requestPermission()
 *      synchronously inside the click handler (user gesture).
 *
 * "Creation outcome unknown": a create POST without an HTTP answer (or with a 5xx) may still
 * have inserted the row (no idempotency key on the server, CODEX.md Q2). The job stops in
 * `create_unknown`; Retry lists the workspace's recordings and adopts the one carrying this
 * job's unique title before it would ever create again.
 */

import { createLog } from './log.js';
import { createApi, PATHS, ApiError, TransportError, AuthLostError, ClientRefusal } from './api.js';
import { pickWorkspace } from './workspace.js';
import { createAuth, hardenStorage, ACCOUNT_KEY } from './auth.js';
import { createClaim, CLAIM_GRACE_MS } from './claim.js';
import * as ledger from './ledger.js';
import { pickAsset, openAsset, performUpload, withRetry, sleep, summarizeRecording, AssetError, ROLE_SLUG, RETRY_AFTER_MAX_MS } from './upload.js';
import { fetchAndStoreTranscript, requestExport } from './transcript.js';

export const CONSENT_KEY = 'ironmemo.ingestConsent.v1';
// v2 (I4b part 2): the disclosure now says that the e-mail is verified before the first transcription. Nobody
// outside the benches ever accepted v1 (the feature has not shipped), so the bump costs no one a re-prompt.
export const CONSENT_VERSION = 2;
export const CONSENT_TEXT_ID = 'cloud-en-v2-email';
export const DEFAULT_API_BASE = 'https://app.ironmemo.com';
const TERMINAL = new Set(['completed', 'error', 'deleted']);
/**
 * P300-2: the pipeline PARKS a recording the account cannot pay for (backend since 2026-09-14: status
 * `needs_payment`). Neither terminal nor progress: a top-up re-queues it on the server by itself
 * (iron-recordings actions.py payment_completed, origin/main 4fc0423), so the job leaves the poll loop
 * and the page re-reads it on its own triggers (page open, return to the tab, a slow timer while visible).
 */
export const PARKED = 'needs_payment';
/** A parked job is re-read at most this often by the page's timer (and never while the page is hidden). */
export const PARKED_RECHECK_MS = 60 * 1000;
const RESUMABLE =new Set(['session', 'creating', 'create_unknown', 'uploading', 'finalizing', 'finalize_unknown', 'processing']);
/** Failure reasons after which Retry picks the workspace again (only while no recording exists on the server). */
const REPICK_WORKSPACE = new Set(['forbidden', 'not_found', 'no_workspace', 'ok']);
/** A `queued` older than this is its own UI state: measured 2026-09-13, a 3-hour silent stall with no error on any route. */
export const WAIT_LONG_MS = 10 * 60 * 1000;
/** How often a stored transcript is checked against the server's updated_at (a paid unlock reprocesses the recording). */
export const REVISION_CHECK_MS = 60 * 60 * 1000;

/** When a processing job has been waiting longer than WAIT_LONG_MS: the timestamp it has been waiting since, else null. */
export function waitingSince(job) {
  if (job?.state !== 'processing') return null;
  const since = job.timings?.processingSince ?? job.completeIntentAt ?? job.timings?.firstStatusAt ?? null;
  return since && Date.now() - since > WAIT_LONG_MS ? since : null;
}

export { sourceTypeFromUrl } from './source-type.js';

function errInfo(e) {
  return { kind: e?.kind ?? e?.name ?? 'error', status: e?.status ?? null, code: e?.code ?? null, reason: e?.reason ?? null, message: String(e?.message ?? e).slice(0, 300), at: Date.now() };
}

function clamp(n, lo, hi) { const x = Number(n); return Number.isFinite(x) ? Math.min(hi, Math.max(lo, x)) : lo; }

/**
 * Why a recording is parked. The DTO names only the credits case (`failed_insufficient_credits`, views.py
 * _failed_for_credits); a park raised before billing answered carries the free-minutes reason instead and
 * reads false there (free_cap.py _preflight_cap). Both mean the same to the user: it waits for a payment.
 */
function parkReason(rec) { return rec?.failed_insufficient_credits ? 'insufficient_credits' : 'payment_required'; }

/**
 * P300-26: why the server ended a recording in `error`. Since 2026-11-04 (iron-note-backend 2f85e25c,
 * stapel-recordings 0.43.0) a recording in which every speech-to-text provider heard nothing ends with
 * failure_message_key `error.409.recording_no_speech` (failure_reason `no_speech`): a terminal outcome,
 * a retry returns the same empty answer. The key is the server's final sentence (views.py
 * _recording_to_dto: media fault → hold → staff acknowledgement), so it decides; the reason is the
 * fallback for a DTO without the key. Older failures (`empty_transcript`, all providers empty) carry the
 * same key. Every other failure keeps the generic `server_<status>`.
 *
 * P300-30 (BACKLOG P300-7): the other keys `_recording_to_dto` can send (iron-note-backend origin/main b6f0d182,
 * 2026-11-08: media_faults._MESSAGE_KEYS, source_hold.failure_message_key, acknowledge.CUSTOMER_MESSAGE_KEYS), each
 * with the server's own sentence in recordings_ext/errors.py. A key not listed here stays generic — unless the row
 * carries `failure_under_investigation: true` (P300-30c): staff are on it whatever the key, so it reads as held.
 */
const FAILURE_KEYS = new Map([
  ['error.409.recording_no_speech', 'no_speech'],
  ['error.500.recording_failed_staff_notified', 'staff_notified'],  // a held failure: staff were paged
  ['error.409.recording_needs_reupload', 'needs_reupload'],         // the stored audio is gone (or staff said so)
  ['error.409.recording_upload_incomplete', 'upload_incomplete'],   // failure_reason upload_abandoned
  ['error.409.recording_duplicate_upload', 'duplicate'],            // staff acknowledged a duplicate; see duplicate_of
  ['error.400.file_incomplete', 'file_incomplete'],                 // no readable audio index
]);
function serverFailureReason(rec) {
  if (rec?.failed_insufficient_credits) return 'insufficient_credits';
  // P300-30d: a deleted row is never held. With the staff key or the flag it read as staff_notified, and checkParked
  // (neither needs_payment nor error) unparked it, poll read `deleted` and held it again — «looking into it» for a
  // deleted recording, re-read every minute. It keeps the reason 2.2.5 gave it.
  if (rec?.status === 'deleted') return 'server_deleted';
  const key = rec?.failure_message_key ?? null;
  if (key !== null && FAILURE_KEYS.has(key)) return FAILURE_KEYS.get(key);
  if (key === null && rec?.failure_reason === 'no_speech') return 'no_speech';
  // the key is absent or unknown here; a known key above still wins over the flag
  if (rec?.failure_under_investigation === true) return 'staff_notified';
  return `server_${rec?.status}`;
}

/**
 * P300-30: a failed row that the server may still change — staff look into a held failure and then re-run it or
 * give a verdict (needs_reupload, duplicate). Such a row is re-read like a parked one (checkParked).
 */
const HELD_REASONS = new Set(['staff_notified']);
const isRecheckable = (job) => job.state === PARKED || (job.state === 'error' && HELD_REASONS.has(job.stateReason));

/** P300-30: the server says the file has to be sent again; «Upload again» starts a NEW recording from the local file. */
const REUPLOAD_REASONS = new Set(['needs_reupload', 'upload_incomplete']);

/**
 * P300-3: a price read (and, P300-3b, an account-line read) that takes longer than this is dropped; a dropped price
 * never blocks the upload (the server still decides).
 */
export const QUOTE_TIMEOUT_MS = 8000;

const DEADLINE = Symbol('deadline');
/**
 * P300-3b: run `work(signal)` with its fetches aborted after `ms`; DEADLINE when it has still not settled a second
 * later. The second lets aborted fetches settle, so the halves that did answer are kept; the race itself covers what
 * ignores the signal — the session check and a token refresh (auth.js postPlain).
 */
async function withDeadline(work, ms) {
  const ctl = new AbortController();
  let abortTimer, giveUpTimer;
  const late = new Promise((resolve) => {
    abortTimer = setTimeout(() => { ctl.abort(); giveUpTimer = setTimeout(() => resolve(DEADLINE), 1000); }, ms);
  });
  try { return await Promise.race([work(ctl.signal), late]); }
  finally { clearTimeout(abortTimer); clearTimeout(giveUpTimer); }
}

/** A JSON count (credits, seconds), or null. An absent field is unknown, never zero (the web app's readFreeMinutes rule). */
function count(v) { return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null; }

/**
 * P300-3: does the server's price for one recording warrant a stop before the upload? Server numbers only.
 * - 'partial': the server says not in full and names the seconds it would process (the free remainder);
 * - 'wait':    not in full and nothing to process → the recording parks in needs_payment (P300-2);
 * - 'short':   the server said "in full", but the wallet holds less than the price. Every length up to the plan's
 *              10 minutes is answered `covered_by: plan` without asking the meter or the wallet (entitlement.py
 *              entitlement_for, origin/main 4fc0423; measured 2026-10-07), while the conversion asks both and
 *              billing charges every completed run (iron-billing actions.py debit_for_completed_recording).
 * P300-3b: a wallet of 0 is 'wait' whatever the cap: at conversion the free remainder is billable too, and a balance
 * that buys under the minimum usable length is refused and parks — no preview (affordability.py verdict_for,
 * affordable_seconds(0) = 0; free_cap.py _preflight_cap, origin/main 4fc0423).
 * Null = go ahead. `email_required` is the claim dialog's job, not a price.
 */
export function quoteShortfall(q) {
  if (!q || q.reason === 'email_required') return null;
  const empty = q.balance === 0;
  if (q.fullLength === false) return !empty && (q.capSeconds ?? 0) > 0 ? 'partial' : 'wait';
  if (q.balance != null && q.creditsRequired != null && q.balance < q.creditsRequired) return empty ? 'wait' : 'short';
  return null;
}

function stampUtc(ms) {
  const d = ms ? new Date(ms) : new Date();
  return d.toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
}

export class IngestController {
  constructor({ settings } = {}) {
    const u = settings?.upload ?? {};
    this.apiBase = (typeof u.apiBase === 'string' && u.apiBase.trim()) ? u.apiBase.trim() : DEFAULT_API_BASE;
    this.origin = new URL(this.apiBase).origin;
    this.originPattern = `${this.origin}/*`;
    this.enabled = u.enabled !== false;
    this.concurrency = clamp(u.concurrency ?? 3, 1, 8);
    // 'email' (default, product rule «б» 2026-09-13): a verified e-mail before the first upload; 'guest': the I4a path.
    this.authMode = u.authMode === 'guest' ? 'guest' : 'email';
    this.log = createLog('controller');
    this.auth = createAuth({ apiOrigin: this.origin, log: createLog('auth') });
    this.api = createApi({ baseUrl: this.origin, auth: this.auth, log: createLog('api') });
    this.claim = createClaim({ api: this.api, auth: this.auth, log: createLog('claim') });
    this.owner = this.auth.pageId;
    this.jobs = new Map();
    this.running = new Map();
    this.listeners = new Set();
    this.allowance = null;          // P300-3: {at, balance, debt, remainingSeconds, freeCapSeconds, reason} from the server
    this.allowanceInflight = null;
    this.consent = null;
    this.limits = null;
  }

  async init() {
    this.hardening = await hardenStorage();
    this.consent = (await chrome.storage.local.get(CONSENT_KEY))[CONSENT_KEY] ?? null;
    for (const j of await ledger.listJobs()) this.jobs.set(j.sessionId, j);
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local') return;
      for (const [k, ch] of Object.entries(changes)) {
        if (k.startsWith(ledger.JOB_PREFIX)) {
          const sid = k.slice(ledger.JOB_PREFIX.length);
          if (ch.newValue) this.jobs.set(sid, ch.newValue); else this.jobs.delete(sid);
          this.emit(sid);
        } else if (k === CONSENT_KEY) this.consent = ch.newValue ?? null;
        else if (k === ACCOUNT_KEY) {
          this.auth.invalidateCache();
          const oldUser = ch.oldValue?.user?.id ?? null;
          const newUser = ch.newValue?.user?.id ?? null;
          if (oldUser !== newUser) this.pauseAll('account_changed').catch(() => {});
          this.emit('__account');
        }
      }
    });
    try {
      chrome.permissions.onRemoved.addListener((p) => {
        const host = new URL(this.origin).host;
        if ((p?.origins ?? []).some((o) => o === this.originPattern || o.includes(host))) this.pauseAll('permission_revoked');
      });
    } catch { /* no permissions API in this context */ }
    this.log('init', { origin: this.origin, jobs: this.jobs.size, consent: this.hasConsent(), hardening: this.hardening, authMode: this.authMode });
    return this;
  }

  // ── consent + permission (network-free) ─────────────────────────────────────────────
  hasConsent() { return this.consent?.version === CONSENT_VERSION; }
  async recordConsent() {
    this.consent = { version: CONSENT_VERSION, textId: CONSENT_TEXT_ID, acceptedAt: Date.now() };
    await chrome.storage.local.set({ [CONSENT_KEY]: this.consent });
    this.log('consent_recorded', { version: CONSENT_VERSION, textId: CONSENT_TEXT_ID });
  }
  async hasPermission() {
    try { return await chrome.permissions.contains({ origins: [this.originPattern] }); } catch { return false; }
  }
  /** Call this SYNCHRONOUSLY at the top of a click handler: Chrome requires a user gesture. */
  requestPermission() {
    return chrome.permissions.request({ origins: [this.originPattern] });
  }
  async isOriginAllowed(origin) {
    try { return await chrome.permissions.contains({ origins: [`${origin}/*`] }); } catch { return false; }
  }

  // ── account / e-mail claim (I4b part 2) ─────────────────────────────────────────────
  accountStatus() { return this.auth.status(); }
  /** Product rule «б»: with authMode 'email' nothing is uploaded until the e-mail is verified (a guest or no account → the claim dialog first). */
  async needsEmail() {
    if (this.authMode !== 'email') return false;
    const st = await this.auth.status();
    return !(st.hasAccount && st.kind === 'user');
  }
  /** Sign out = pause running uploads, server logout (best effort) + local wipe; completed jobs remember why the server copy is out of reach. */
  async signOut() {
    this.auth.invalidateCache();
    this.setAllowance(null);
    for (const sid of [...this.running.keys()]) await this.pause(sid, 'signed_out');
    const r = await this.claim.signOut();
    for (const job of [...this.jobs.values()]) {
      if (job.state !== 'completed' || job.localDeleted) continue;
      job.authLost = { at: Date.now(), reason: 'signed_out' };
      await ledger.putJob(job); this.jobs.set(job.sessionId, job); this.emit(job.sessionId);
    }
    this.log('signed_out', { serverOk: r.serverOk, status: r.status });
    this.emit('__account');
    return r;
  }

  // ── observers ────────────────────────────────────────────────────────────────────────
  subscribe(cb) { this.listeners.add(cb); return () => this.listeners.delete(cb); }
  emit(sid) {
    const job = this.jobs.get(sid) ?? null;
    for (const cb of this.listeners) { try { cb(sid, job); } catch (e) { console.error('[ingest] listener failed', e); } }
  }
  getJob(sid) { return this.jobs.get(sid) ?? null; }
  isRunning(sid) { return this.running.has(sid); }

  // ── P300-3: what the account has left, and what one recording costs (server numbers only) ──────
  /**
   * The account line: the wallet's balance (GET /billing/api/v1/wallet) and the free-minutes meter
   * (GET /recordings/api/entitlement without a duration). Never a local counter: a failed read or an absent
   * field leaves that half out — an unknown balance is not a zero balance. A read younger than `maxAgeMs`
   * is reused; one read at a time. Measured 2026-10-07 on the test account: every completed recording is
   * charged in credits, inside the free minutes too, so the balance is the number that decides.
   */
  async readAllowance({ maxAgeMs = 0 } = {}) {
    const prev = this.allowance;
    if (prev && maxAgeMs > 0 && Date.now() - prev.at < maxAgeMs) return prev;
    if (this.allowanceInflight) return this.allowanceInflight;
    this.allowanceInflight = (async () => {
      // P300-3b: bounded — a read that never settles would hold allowanceInflight, and every later read with it
      const a = await withDeadline(async (signal) => {
        const st = await this.auth.status();
        if (!st.hasAccount || !(await this.hasPermission())) return null;
        const [w, m] = await Promise.allSettled([this.api.get(PATHS.wallet, { signal }), this.api.get(PATHS.entitlement, { signal })]);
        const wallet = w.status === 'fulfilled' ? w.value : null;
        const meter = m.status === 'fulfilled' ? m.value : null;
        return {
          at: Date.now(), balance: count(wallet?.balance), debt: count(wallet?.debt_outstanding),
          remainingSeconds: count(meter?.remaining_seconds), freeCapSeconds: count(meter?.free_cap_seconds),
          reason: typeof meter?.reason === 'string' ? meter.reason : null,
        };
      }, QUOTE_TIMEOUT_MS);
      if (a === DEADLINE) { this.log('allowance', { timeout: true }); return this.allowance; } // the next trigger reads again
      if (!a) { if (this.allowance) this.setAllowance(null); return null; }
      this.log('allowance', { balance: a.balance, remaining: a.remainingSeconds, reason: a.reason });
      this.setAllowance(a);
      return a;
    })().finally(() => { this.allowanceInflight = null; });
    return this.allowanceInflight;
  }
  setAllowance(a) { this.allowance = a; this.emit('__allowance'); }
  topUpUrl() { return `${this.origin}${PATHS.billingPage}`; }

  /**
   * quote(durationSec): the server's price for a recording of this length, asked right before an upload —
   * GET /recordings/api/entitlement?duration_seconds=N, plus the wallet, because the server leaves the balance
   * out whenever the plan answers first. Null when it cannot be asked or does not answer in QUOTE_TIMEOUT_MS:
   * a missing price never blocks an upload; the server decides at conversion (a park → P300-2).
   */
  async quote(durationSec) {
    const n = Number(durationSec);
    if (!Number.isFinite(n) || n <= 0) return null;
    const secs = Math.max(1, Math.ceil(n));
    // P300-3b: the deadline covers the session check and a token refresh too — the row waits on this with no button
    const out = await withDeadline(async (signal) => {
      const st = await this.auth.status();
      if (!st.hasAccount || !(await this.hasPermission())) return null;
      const [qr, wr] = await Promise.allSettled([
        this.api.get(`${PATHS.entitlement}?duration_seconds=${secs}`, { signal }),
        this.api.get(PATHS.wallet, { signal }),
      ]);
      const q = qr.status === 'fulfilled' ? qr.value : null;
      const wallet = wr.status === 'fulfilled' ? wr.value : null;
      if (wallet && this.allowance) this.setAllowance({ ...this.allowance, at: Date.now(), balance: count(wallet.balance), debt: count(wallet.debt_outstanding) });
      if (count(q?.credits_required) == null) { this.log('quote_unavailable', { secs, error: qr.status === 'rejected' ? errInfo(qr.reason) : null }); return null; }
      const res = {
        at: Date.now(), durationSeconds: secs, creditsRequired: count(q.credits_required),
        balance: count(q.credits_balance) ?? count(wallet?.balance),
        coveredBy: typeof q.covered_by === 'string' ? q.covered_by : null,
        fullLength: typeof q.full_length_allowed === 'boolean' ? q.full_length_allowed : null,
        capSeconds: count(q.cap_seconds), reason: typeof q.reason === 'string' ? q.reason : null,
      };
      this.log('quote', { secs, credits: res.creditsRequired, balance: res.balance, coveredBy: res.coveredBy, fullLength: res.fullLength, cap: res.capSeconds, stop: quoteShortfall(res) });
      return res;
    }, QUOTE_TIMEOUT_MS);
    if (out === DEADLINE) { this.log('quote_unavailable', { secs, error: { kind: 'timeout' } }); return null; }
    return out;
  }

  // ── entry points used by the page ────────────────────────────────────────────────────
  /**
   * start(session): consent + permission must already hold. `session` comes from the
   * Recordings page: {sid, files, report, recovery, status, startedAt}. `opts.quote` = the price the page read
   * just before (P300-3); a new job keeps it so its row can say what the recording costs while it travels.
   */
  async start(session, opts = {}) {
    const sid = session.sid;
    if (!this.hasConsent()) throw new Error('Cloud processing has not been accepted yet.');
    if (!(await this.hasPermission())) throw new Error(`Access to ${this.origin} was not granted.`);
    if (await this.needsEmail()) { const e = new Error('Verify your e-mail first — the free minutes are granted per account.'); e.kind = 'email_required'; throw e; }
    const existing = this.jobs.get(sid);
    if (existing && this.running.has(sid)) return existing;
    // A job whose server copy was deleted is over: «Transcribe again» starts a NEW recording. Before P300-2
    // start() handed the old job back here, so that button did nothing after «Delete on server».
    if (existing?.state === 'completed' && !existing.serverDeleted) return existing;

    const lease = await ledger.acquireLease(sid);
    if (!lease.ok) throw new Error('Another Recordings tab is already handling this recording.');

    try {
      let job;
      // P300-30: after «needs reupload» / «upload incomplete» the old server row has no usable audio; the
      // same row cannot take the file again, so «Upload again» sends it as a new recording.
      const reupload = existing?.state === 'error' && REUPLOAD_REASONS.has(existing.stateReason);
      if (existing?.recordingId && existing.state !== 'cancelled' && !existing.serverDeleted && !reupload) {
        job = { ...existing, state: existing.pausedFrom ?? existing.state, pausedFrom: null };
        if (job.state === 'paused' || job.state === 'error') job.state = job.uploadId ? 'uploading' : 'session';
      } else {
        const asset = pickAsset(session); // throws AssetError with a user-facing message
        job = this.newJob(session, asset);
        // P300-30c: a server row this session made before stays on the server (Upload again leaves it) under the same
        // title; remember it, so that a lost create is never resolved to it (resolveUnknownCreate).
        const previous = [...(existing?.previousRecordingIds ?? []), existing?.recordingId].filter((id) => typeof id === 'string' && id);
        if (previous.length) job.previousRecordingIds = [...new Set(previous)];
        const q = opts.quote;
        if (q?.creditsRequired != null) job.quote = { creditsRequired: q.creditsRequired, balance: q.balance ?? null, at: q.at ?? Date.now() };
      }
      await ledger.putJob(job); this.jobs.set(sid, job); this.emit(sid);
      return this.run(sid, lease.release);
    } catch (e) { lease.release(); throw e; }
  }

  newJob(session, asset) {
    const sid = session.sid;
    const roles = session.report?.appliedReport?.roles ?? [];
    const sourceType = session.report?.appliedReport?.sourceType
      ?? (roles.includes('remote_tab') ? 'other' : 'dictaphone');
    const title = `IronMemo recording ${stampUtc(session.startedAt)} · ${sid.slice(0, 8)}`;
    return {
      schemaVersion: ledger.LEDGER_SCHEMA, sessionId: sid, apiOrigin: this.origin, userId: null, accountKind: null,
      workspaceId: null, title, sourceType,
      filename: `ironmemo-${sid.slice(0, 8)}-${ROLE_SLUG[asset.role] ?? asset.role}.${asset.ext}`,
      createBody: {
        workspace_id: null, title, source_type: sourceType, language_mode: 'auto', language: null,
        diarization_enabled: sourceType !== 'dictaphone', provider_override: null,
        filename: `ironmemo-${sid.slice(0, 8)}-${ROLE_SLUG[asset.role] ?? asset.role}.${asset.ext}`, full_length: false,
      },
      asset, state: 'session', stateReason: null, pausedFrom: null,
      recordingId: null, transport: null, uploadId: null, partSizeBytes: null, parts: [], singlePut: null,
      storageOrigin: null, expiresAt: null, bytesSent: 0, attempts: 0, lastError: null,
      completeIntentAt: null, server: null, pollCount: 0, meetingPage: null,
      timings: { startedAt: Date.now() }, consentVersion: this.consent?.version ?? null, consentTextId: this.consent?.textId ?? null,
      createdAt: Date.now(), updatedAt: Date.now(), localDeleted: false,
      transcript: null, serverDeleted: null, authLost: null, // I4b
    };
  }

  /**
   * Resume every unfinished job (page open / extension reload). Needs consent + permission.
   * Web Locks release instantly on page close, so blocked leases resolve quickly.
   */
  async resumeAll() {
    if (!this.hasConsent() || !(await this.hasPermission())) return [];
    const out = [];
    let blocked = false;
    const acct = await this.auth.status(); // without an identity there is nothing to sync for completed jobs
    for (const job of [...this.jobs.values()]) {
      if (job.localDeleted || !RESUMABLE.has(job.state) || this.running.has(job.sessionId)) continue;
      if (job.state === 'creating') { job.state = 'create_unknown'; job.stateReason = 'page_closed_during_create'; await ledger.putJob(job); }
      const lease = await ledger.acquireLease(job.sessionId);
      if (!lease.ok) { blocked = true; this.log('resume_lease_busy', { sid: job.sessionId }); continue; }
      out.push(this.run(job.sessionId, lease.release));
    }
    // I4b: completed jobs — fetch a transcript that is not stored yet (jobs finished by an
    // earlier version, or a failed fetch), and re-check the server revision once an hour.
    for (const job of [...this.jobs.values()]) {
      if (!acct.hasAccount || job.state !== 'completed' || job.localDeleted || job.serverDeleted || this.running.has(job.sessionId)) continue;
      const t = job.transcript;
      const needFetch = !t || t.state !== 'stored';
      const needCheck = t?.state === 'stored' && Date.now() - (t.checkedAt ?? 0) > REVISION_CHECK_MS;
      if (needFetch || needCheck) out.push(this.syncCompleted(job.sessionId));
    }
    // P300-2: a parked job — one status read per page open (a top-up re-queues it on the server).
    // P300-30: the same for a held failure (staff may re-run it or give a verdict).
    for (const job of [...this.jobs.values()]) {
      if (!acct.hasAccount || !isRecheckable(job) || job.localDeleted || job.serverDeleted || this.running.has(job.sessionId)) continue;
      out.push(this.checkParked(job.sessionId));
    }
    if (blocked && !this.resumeTimer) {
      this.resumeTimer = setTimeout(() => { this.resumeTimer = null; this.resumeAll().catch(() => {}); }, 10_000);
    }
    return Promise.all(out);
  }

  /** Best-effort on pagehide: abort running operations and release all held Web Locks. */
  releaseAllLeases() {
    for (const [, entry] of this.running) { entry.abort?.abort(); if (typeof entry.release === 'function') entry.release(); }
  }

  async pause(sid, reason = 'user') {
    const job = this.jobs.get(sid);
    if (!job) return null;
    const r = this.running.get(sid);
    if (!RESUMABLE.has(job.state) && !r) return job;
    job.pausedFrom = job.state === 'creating' ? 'create_unknown' : job.state;
    job.state = 'paused'; job.stateReason = reason;
    await ledger.putJob(job); this.jobs.set(sid, job);
    r?.abort.abort();
    this.log('paused', { sid, reason, from: job.pausedFrom });
    this.emit(sid);
    return job;
  }

  async pauseAll(reason) {
    for (const sid of [...this.running.keys()]) await this.pause(sid, reason);
  }

  /** Continue a paused job (permission and consent are re-checked inside run()). */
  async resume(sid) {
    const job = this.jobs.get(sid);
    if (!job || this.running.has(sid)) return job ?? null;
    if (job.state === 'paused' || job.state === 'error' || job.state === 'create_unknown' || job.state === 'finalize_unknown') {
      const lease = await ledger.acquireLease(sid);
      if (!lease.ok) throw new Error('Another Recordings tab is already handling this recording.');
      try {
        if (job.state === 'paused') { job.state = job.pausedFrom ?? (job.uploadId ? 'uploading' : 'session'); job.pausedFrom = null; }
        else if (job.state === 'error') {
          if (job.stateReason === 'auth_lost' && this.authMode === 'guest') { await this.auth.logout(); job.state = 'session'; job.userId = null; job.workspaceId = null; job.workspace = null; job.recordingId = null; job.uploadId = null; job.parts = []; job.singlePut = null; job.transport = null; }
          else if (job.uploadId) job.state = job.completeIntentAt ? 'finalizing' : 'uploading';
          else if (job.recordingId) job.state = 'uploading';
          else {
            // Nothing exists on the server yet, so the workspace may be chosen again — and must be when
            // the refusal concerns it (access removed, workspace deleted, an empty list, 2.1.0's `ok`):
            // retrying with the same id would repeat the same refusal forever.
            if (REPICK_WORKSPACE.has(job.stateReason)) { job.workspaceId = null; job.workspace = null; job.createBody.workspace_id = null; }
            job.state = 'session';
          }
        }
        job.stateReason = null;
        await ledger.putJob(job); this.jobs.set(sid, job); this.emit(sid);
        return this.run(sid, lease.release);
      } catch (e) { lease.release(); throw e; }
    }
    return this.run(sid);
  }

  /** Explicit cancel: abort the transfer, release the multipart parts, keep a tombstone record. */
  async cancel(sid) {
    const job = this.jobs.get(sid);
    if (!job) return null;
    this.running.get(sid)?.abort.abort();
    if (job.transport === 'multipart' && job.uploadId && job.recordingId && !job.completeIntentAt) {
      try { await this.api.del(PATHS.abort(job.recordingId, job.uploadId)); job.abortedOnServer = true; }
      catch (e) { job.abortedOnServer = false; this.log('abort_failed', { kind: e.kind ?? e.name }); }
    }
    job.state = 'cancelled'; job.stateReason = 'user'; job.pausedFrom = null;
    await ledger.putJob(job); this.jobs.set(sid, job); this.emit(sid);
    return job;
  }

  /** The Recordings page is deleting the OPFS directory: stop and tombstone, never recreate. */
  async onSessionDeleted(sid) {
    const job = this.jobs.get(sid);
    if (!job) return;
    this.running.get(sid)?.abort.abort();
    job.localDeleted = true;
    if (RESUMABLE.has(job.state) || job.state === 'paused') { job.state = 'cancelled'; job.stateReason = 'local_deleted'; }
    await ledger.putJob(job); this.jobs.set(sid, job); this.emit(sid);
  }

  // ── the state machine ────────────────────────────────────────────────────────────────
  async run(sid, release = null) {
    if (this.running.has(sid)) { if (release) release(); return this.jobs.get(sid); }
    if (!release) {
      const lease = await ledger.acquireLease(sid);
      if (!lease.ok) return this.jobs.get(sid);
      release = lease.release;
    }
    const abort = new AbortController();
    const signal = abort.signal;
    this.running.set(sid, { abort, release });
    const log = this.log;
    const save = async (job) => { this.jobs.set(sid, job); await ledger.putJob(job); this.emit(sid); };
    let job = this.jobs.get(sid);
    try {
      if (!job) throw new Error('no job record');
      if (!this.hasConsent()) { job.state = 'paused'; job.stateReason = 'consent_missing'; await save(job); return job; }
      if (!(await this.hasPermission())) { job.pausedFrom = job.state; job.state = 'paused'; job.stateReason = 'permission_missing'; await save(job); return job; }

      if (['session', 'creating', 'create_unknown', 'uploading', 'finalizing', 'finalize_unknown'].includes(job.state)) {
        if (await this.needsEmail()) { job.pausedFrom = job.state; job.state = 'paused'; job.stateReason = 'email_required'; await save(job); log('paused', { sid, reason: 'email_required' }); return job; }
        const acc = await this.auth.ensureSession();
        const currentUserId = acc.user?.id ?? null;
        if (job.userId && currentUserId && job.userId !== currentUserId) {
          const st = await this.auth.status();
          if (st.previousUserId === job.userId) {
            job.userId = currentUserId; job.accountKind = acc.kind;
          } else {
            job.state = 'error'; job.stateReason = 'wrong_account';
            job.lastError = { kind: 'wrong_account', message: `Job belongs to ${job.userId}, current account is ${currentUserId}`, at: Date.now() };
            await save(job);
            log('wrong_account', { sid, jobUserId: job.userId, currentUserId });
            return job;
          }
        } else {
          job.userId = currentUserId; job.accountKind = acc.kind;
        }
        if (!job.workspaceId) {
          job.workspaceId = await this.resolveWorkspace(signal, job, save);
          job.createBody.workspace_id = job.workspaceId; job.stateReason = null;
          await save(job);
        }
        if (!this.limits) {
          this.limits = await withRetry(() => this.api.get(PATHS.uploadLimits, { signal }), { signal, log, what: 'upload_limits' });
          log('upload_limits', { max: this.limits?.max_upload_bytes, partSize: this.limits?.multipart_part_size, ext: (this.limits?.allowed_extensions ?? []).length });
        }
        if (Number.isFinite(this.limits?.max_upload_bytes) && job.asset.bytes > this.limits.max_upload_bytes) {
          throw new AssetError(`The file (${job.asset.bytes} bytes) exceeds the server limit of ${this.limits.max_upload_bytes} bytes.`, 'too_large');
        }
        const allowed = this.limits?.allowed_extensions;
        if (Array.isArray(allowed) && allowed.length && !allowed.includes(job.asset.ext)) {
          throw new AssetError(`The server does not accept .${job.asset.ext} files.`, 'unsupported');
        }
      }

      if (job.state === 'session') { job.state = 'creating'; await save(job); }
      if (job.state === 'create_unknown') await this.resolveUnknownCreate(job, signal, save);
      if (job.state === 'creating') {
        const t0 = performance.now();
        let rec;
        try { rec = await this.api.post(PATHS.recordings, job.createBody, { signal }); } // sent ONCE, never retried blindly
        catch (e) {
          if (e?.name === 'AbortError') throw e;
          if (e instanceof TransportError || e?.kind === 'server' || e?.kind === 'rate_limited') {
            job.state = 'create_unknown'; job.stateReason = e.kind; job.lastError = errInfo(e); await save(job);
            log('create_unknown', { kind: e.kind, status: e.status ?? null });
            return job;
          }
          throw e;
        }
        job.recordingId = rec.id; job.timings.createMs = Math.round(performance.now() - t0); job.server = summarizeRecording(rec);
        job.state = 'uploading'; await save(job);
        log('created', { recordingId: rec.id, ms: job.timings.createMs, status: rec.status });
      }

      if (['uploading', 'finalizing', 'finalize_unknown'].includes(job.state)) {
        const dir = await this.sessionDir(sid);
        const blob = await openAsset(dir, job.asset);
        if (blob.size !== job.asset.bytes) throw new AssetError('The local file changed since the upload started; start over from the Recordings page.', 'asset_changed');
        await performUpload({
          api: this.api, job, blob, limits: this.limits, save, signal, concurrency: this.concurrency, log,
          onProgress: () => this.emit(sid), isOriginAllowed: (o) => this.isOriginAllowed(o),
        });
      }

      if (job.state === 'processing') await this.poll(job, signal, save);
      return job;
    } catch (e) {
      if (e?.name === 'AbortError') { log('aborted', { sid, state: this.jobs.get(sid)?.state }); return this.jobs.get(sid); }
      job.lastError = errInfo(e); job.attempts = (job.attempts ?? 0) + 1;
      if (e instanceof AuthLostError) { job.state = 'error'; job.stateReason = 'auth_lost'; }
      else if (e instanceof AssetError) { job.state = 'error'; job.stateReason = e.reason; }
      // An unknown create/finalize stays unknown (Retry must check the server first), but it keeps the
      // reason the check failed — `ambiguous_create` or a refused list — so the page can say it.
      else if (job.state === 'create_unknown' || job.state === 'finalize_unknown') job.stateReason = e.kind ?? e.name;
      // P300-30: the upload gates answer 403 error.403.email_required for an account without a claimed e-mail when
      // guests get no free minutes (views.py _processing_gate) — the same pause as the local check above.
      else if (e instanceof ApiError && e.code === 'error.403.email_required') { job.pausedFrom = job.state; job.state = 'paused'; job.stateReason = 'email_required'; }
      else { job.state = 'error'; job.stateReason = e.kind ?? e.name; }
      await save(job);
      log('job_failed', { sid, state: job.state, reason: job.stateReason, kind: e.kind ?? e.name, status: e.status ?? null, message: e.message });
      return job;
    } finally {
      const entry = this.running.get(sid);
      if (entry?.abort === abort) { this.running.delete(sid); if (entry.release) entry.release(); }
      this.emit(sid);
    }
  }

  /**
   * The workspace is chosen the way the web app chooses it (workspace.js). An EMPTY list means
   * "not yet": a guest's personal workspace is created asynchronously after enrolment (stapel-auth
   * `auth.user.enrolled` milestone → workspaces service). Measured 2026-09-13: spike-01 had it on
   * the first read; spike-02, under a slow production, did not get it within 20 s. So: up to
   * ~2 minutes, with the job visibly in `workspace_wait`.
   */
  async resolveWorkspace(signal, job = null, save = null) {
    const started = Date.now();
    for (let attempt = 0; attempt < 30; attempt++) {
      const data = await withRetry(() => this.api.get(PATHS.workspaces, { signal }), { signal, log: this.log, what: 'workspaces' });
      const pick = pickWorkspace(data);
      if (pick) {
        this.log('workspace_chosen', { source: pick.source, type: pick.type, count: pick.count, id8: pick.id.slice(0, 8) });
        // Kept for the Recordings page: with several workspaces it names the one the recording went to.
        if (job) job.workspace = { source: pick.source, type: pick.type, name: pick.name, count: pick.count };
        return pick.id;
      }
      if (Date.now() - started > 120_000) break;
      this.log('workspace_wait', { attempt: attempt + 1, waitedMs: Date.now() - started });
      if (job && save && job.stateReason !== 'workspace_wait') { job.stateReason = 'workspace_wait'; await save(job); }
      await sleep(Math.min(6000, 2000 + attempt * 500), signal);
    }
    throw new ClientRefusal('IronMemo did not prepare a workspace for this account within 2 minutes.', 'no_workspace');
  }

  /**
   * create_unknown → find the recording by this job's unique title; adopt it, else create anew. P300-30c: the rows this
   * session made before (Upload again leaves the failed one in place, same title) are never candidates.
   */
  async resolveUnknownCreate(job, signal, save) {
    const data = await withRetry(() => this.api.get(`${PATHS.recordings}?workspace_id=${encodeURIComponent(job.workspaceId)}`, { signal }), { signal, log: this.log, what: 'list_after_unknown_create' });
    const items = Array.isArray(data?.recordings) ? data.recordings : (Array.isArray(data) ? data : []);
    const previous = new Set(job.previousRecordingIds ?? []);
    const titled = items.filter((r) => r?.title === job.title);
    const matches = titled.filter((r) => !previous.has(r?.id));
    this.log('create_unknown_resolved', { matches: matches.length, listed: items.length, earlierRows: titled.length - matches.length });
    if (matches.length === 1) {
      job.recordingId = matches[0].id; job.server = summarizeRecording(matches[0]); job.state = 'uploading'; job.stateReason = null;
      await save(job);
    } else if (matches.length === 0) {
      job.state = 'creating'; job.stateReason = null; await save(job);
    } else {
      throw new ClientRefusal(`${matches.length} recordings carry this title on the server — cannot pick one safely.`, 'ambiguous_create');
    }
  }

  /** `?workspace=` opens the web app in the recording's workspace (src/api/workspace-context.tsx URL_PARAM,
   *  iron-note-frontend origin/main 3044935): a per-tab context there, never saved. */
  meetingPageUrl(job, recordingId = job.recordingId) {
    return `${this.origin}${PATHS.meetingPage(recordingId)}${job.workspaceId ? `?workspace=${encodeURIComponent(job.workspaceId)}` : ''}`;
  }

  async poll(job, signal, save) {
    let wait = 5000;
    job.pollCount ??= 0;
    for (;;) {
      if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
      const rec = await withRetry(() => this.api.get(PATHS.recording(job.recordingId), { signal }), { signal, log: this.log, what: 'status', attempts: 8, baseMs: 5000 });
      job.pollCount += 1;
      const prev = job.server?.status ?? null;
      job.server = summarizeRecording(rec);
      job.timings.firstStatusAt ??= Date.now();
      if (prev !== rec.status) this.log('status', { status: rec.status, poll: job.pollCount });
      if (rec.status === PARKED) {
        // The meeting page is where the web app sells the top-up for THIS recording (its needs_payment dialog).
        job.meetingPage = this.meetingPageUrl(job);
        job.state = PARKED; job.stateReason = parkReason(rec);
        job.parked = { since: Date.now(), checkedAt: Date.now(), checks: 0, lastError: null };
        await save(job);
        this.log('parked', { status: rec.status, reason: job.stateReason, poll: job.pollCount });
        return;
      }
      if (TERMINAL.has(rec.status)) {
        job.timings.completedAt = Date.now();
        job.meetingPage = this.meetingPageUrl(job);
        if (rec.status === 'completed') {
          job.state = 'completed'; job.stateReason = null;
          await save(job);
          await this.fetchTranscript(job, signal, save); // I4b: the transcript comes back right here
          return;
        }
        job.state = 'error'; job.stateReason = serverFailureReason(rec);
        // P300-30: a held failure is re-read like a parked row; the first automatic read comes a full interval later
        if (HELD_REASONS.has(job.stateReason)) job.parked = { since: Date.now(), checkedAt: Date.now(), checks: 0, lastError: null };
        await save(job);
        return;
      }
      await save(job);
      await sleep(wait, signal);
      wait = Math.min(30_000, Math.round(wait * 1.5));
    }
  }

  // ── I4b: the transcript comes back ───────────────────────────────────────────────────
  /** Fetch + store the transcript of a completed job; failures land in job.transcript, never in job.state. */
  async fetchTranscript(job, signal, save) {
    const sid = job.sessionId;
    job.transcript = { ...(job.transcript ?? {}), state: 'pending', lastError: null };
    await save(job);
    try {
      if (job.localDeleted) { const e = new Error('the local files were deleted'); e.kind = 'local_deleted'; throw e; }
      const dir = await this.sessionDir(sid);
      job.transcript = await fetchAndStoreTranscript({ api: this.api, dir, job, log: this.log, signal, origin: this.origin });
      job.authLost = null;
      await save(job);
    } catch (e) {
      if (e?.name === 'AbortError') throw e;
      const info = errInfo(e);
      job.transcript = { ...(job.transcript ?? {}), state: 'error', lastError: info, checkedAt: Date.now() };
      if (e instanceof AuthLostError) job.authLost = { at: Date.now() };
      await save(job);
      this.log('transcript_failed', { sid, kind: info.kind, status: info.status, code: info.code, message: info.message });
    }
  }

  /**
   * A completed job on page open: read the recording, fetch the transcript when it is not stored,
   * replace the local snapshot when the server's updated_at moved (a paid unlock reprocesses the
   * recording; transcript-v2 may serve the OLD object while that runs, so the status is read first
   * and a non-terminal status goes back to polling), remember a server-side delete.
   */
  async syncCompleted(sid) {
    const job = this.jobs.get(sid);
    if (!job || job.state !== 'completed' || this.running.has(sid)) return job ?? null;
    const lease = await ledger.acquireLease(sid);
    if (!lease.ok) return job;
    const abort = new AbortController();
    const signal = abort.signal;
    this.running.set(sid, { abort, release: lease.release });
    const save = async (j) => { this.jobs.set(sid, j); await ledger.putJob(j); this.emit(sid); };
    try {
      let rec;
      try {
        rec = await withRetry(() => this.api.get(PATHS.recording(job.recordingId), { signal }), { signal, log: this.log, what: 'status_completed', attempts: 3 });
      } catch (e) {
        if (e?.name === 'AbortError') throw e;
        if (e instanceof ApiError && e.status === 404) {
          const st = await this.auth.status();
          if (job.userId && st.userId && job.userId !== st.userId && st.previousUserId !== job.userId) {
            job.authLost = { at: Date.now(), reason: 'wrong_account' };
            job.transcript = { ...(job.transcript ?? {}), checkedAt: Date.now() };
            await save(job); this.log('wrong_account_404', { sid, jobUserId: job.userId, currentUserId: st.userId }); return job;
          }
          if (st.claimedAt && Date.now() - st.claimedAt < CLAIM_GRACE_MS && !job.serverDeleted) {
            job.transcript = { ...(job.transcript ?? {}), checkedAt: Date.now() - REVISION_CHECK_MS + 60_000 };
            await save(job); this.log('server_copy_moving', { sid, sinceClaimMs: Date.now() - st.claimedAt });
            if (!this.movingTimer) this.movingTimer = setTimeout(() => { this.movingTimer = null; this.resumeAll().catch(() => {}); }, 60_000);
            return job;
          }
          job.serverDeleted = job.serverDeleted ?? { at: Date.now(), reason: 'not_found' };
          job.transcript = { ...(job.transcript ?? {}), checkedAt: Date.now() };
          await save(job); this.log('server_copy_gone', { sid }); return job;
        }
        if (e instanceof AuthLostError) {
          job.authLost = { at: Date.now() };
          job.transcript = { ...(job.transcript ?? {}), state: job.transcript?.state === 'stored' ? 'stored' : 'error', lastError: errInfo(e), checkedAt: Date.now() };
          await save(job); return job;
        }
        throw e;
      }
      job.server = summarizeRecording(rec);
      job.authLost = null; // the session answered — an earlier auth loss no longer holds
      if (rec.status !== 'completed') {
        if (rec.status === 'deleted') job.serverDeleted = job.serverDeleted ?? { at: Date.now(), reason: 'server_deleted' };
        else if (!TERMINAL.has(rec.status)) {
          // Reprocessing: keep the local snapshot, poll again; the new run replaces it on completed.
          this.log('reprocess_detected', { sid, status: rec.status });
          job.state = 'processing'; job.stateReason = null; job.timings.processingSince = Date.now();
          await save(job);
          const transferred = this.running.get(sid)?.release;
          this.running.delete(sid);
          return this.run(sid, transferred);
        }
        job.transcript = { ...(job.transcript ?? {}), checkedAt: Date.now() };
        await save(job); return job;
      }
      const t = job.transcript;
      const changed = t?.state === 'stored' && !!t.recordingUpdatedAt && !!rec.updated_at && t.recordingUpdatedAt !== rec.updated_at;
      if (!t || t.state !== 'stored' || changed) {
        if (changed) {
          this.log('transcript_revision_changed', { sid, from: t.recordingUpdatedAt, to: rec.updated_at });
          // an export made before the revision describes the OLD transcript: forget it and remove the file (part-1 carry-over)
          const stale = Object.values(t.exports ?? {}).map((x) => x?.file).filter(Boolean);
          job.transcript = { ...t, exports: {} };
          if (stale.length) { try { const dir = await this.sessionDir(sid); for (const f of stale) { try { await dir.removeEntry(f); } catch { /* already gone */ } } } catch { /* no directory */ } }
        }
        await this.fetchTranscript(job, signal, save);
      } else {
        job.transcript = { ...t, checkedAt: Date.now() };
        await save(job);
      }
      return job;
    } catch (e) {
      if (e?.name !== 'AbortError') {
        this.log('sync_completed_failed', { sid, kind: e.kind ?? e.name, status: e.status ?? null, message: String(e.message ?? e).slice(0, 200) });
        job.transcript = { ...(job.transcript ?? {}), state: job.transcript?.state === 'stored' ? 'stored' : 'error', lastError: errInfo(e), checkedAt: Date.now() };
        await save(job);
      }
      return job;
    } finally {
      const entry = this.running.get(sid);
      if (entry?.abort === abort) { this.running.delete(sid); if (entry.release) entry.release(); }
      this.emit(sid);
    }
  }

  /** «Waiting for the server» → an immediate status read (pause + resume restarts the poll at 5 s). */
  async checkNow(sid) {
    const job = this.jobs.get(sid);
    if (!job || job.state !== 'processing') return job ?? null;
    if (this.running.has(sid)) await this.pause(sid, 'check_now');
    return this.resume(sid);
  }

  /**
   * P300-2: one status read of a parked job. Still `needs_payment` → remember the check. Anything else (a
   * top-up re-queued it, staff unparked it, it failed or was deleted) → back to `processing`; the normal poll
   * handles queued / completed / error / deleted from there. One read, no retry loop: the page's next
   * trigger is the retry.
   */
  async checkParked(sid, { minAgeMs = 0 } = {}) {
    const job = this.jobs.get(sid);
    if (!job || !isRecheckable(job) || job.localDeleted || job.serverDeleted || !job.recordingId || this.running.has(sid)) return job ?? null;
    // the page's own triggers (minAgeMs > 0) also wait out a Retry-After the last read was given (P300-30); the
    // button and page open read at once
    if (minAgeMs && (Date.now() - (job.parked?.checkedAt ?? 0) < minAgeMs || (job.parked?.notBefore ?? 0) > Date.now())) return job;
    const lease = await ledger.acquireLease(sid);
    if (!lease.ok) return job;
    const abort = new AbortController();
    const signal = abort.signal;
    this.running.set(sid, { abort, release: lease.release });
    this.emit(sid);
    const save = async (j) => { this.jobs.set(sid, j); await ledger.putJob(j); this.emit(sid); };
    const mark = (lastError) => { job.parked = { ...(job.parked ?? {}), checkedAt: Date.now(), checks: (job.parked?.checks ?? 0) + 1, lastError }; };
    try {
      let rec;
      try {
        rec = await this.api.get(PATHS.recording(job.recordingId), { signal });
      } catch (e) {
        if (e?.name === 'AbortError') throw e;
        mark(errInfo(e));
        // P300-30c: capped at RETRY_AFTER_MAX_MS (withRetry refuses a longer wait outright; this background re-read has
        // nobody to hand it to, so it waits the cap), so a long Retry-After cannot switch the automatic re-reads off for hours
        if (Number.isFinite(e?.retryAfterMs)) job.parked.notBefore = Date.now() + Math.min(Math.max(0, e.retryAfterMs), RETRY_AFTER_MAX_MS);
        if (e instanceof ApiError && e.status === 404) {
          // the same reading as syncCompleted: another account, a merge still carrying the rows across, or gone
          const st = await this.auth.status();
          if (job.userId && st.userId && job.userId !== st.userId && st.previousUserId !== job.userId) job.authLost = { at: Date.now(), reason: 'wrong_account' };
          else if (!(st.claimedAt && Date.now() - st.claimedAt < CLAIM_GRACE_MS)) job.serverDeleted = { at: Date.now(), reason: 'not_found' };
        } else if (e instanceof AuthLostError) job.authLost = { at: Date.now() };
        await save(job);
        this.log('parked_check_failed', { sid, kind: e.kind ?? e.name, status: e.status ?? null });
        return job;
      }
      job.server = summarizeRecording(rec); job.authLost = null;
      mark(null);
      delete job.parked.notBefore; // P300-30c: an answered read ends the server's wait (mark() keeps the old fields)
      if (rec.status === PARKED) {
        if (job.state !== PARKED) { job.state = PARKED; job.parked = { ...job.parked, since: Date.now() }; job.meetingPage = this.meetingPageUrl(job); }
        job.stateReason = parkReason(rec); await save(job); return job;
      }
      // P300-30: a held failure that is still a failure keeps its row; the reason is read again because a staff
      // verdict (needs_reupload, duplicate) replaces «looking into it»
      if (job.state === 'error' && rec.status === 'error') {
        job.stateReason = serverFailureReason(rec);
        await save(job);
        this.log('held_checked', { sid, reason: job.stateReason, checks: job.parked?.checks });
        return job;
      }
      this.log('unparked', { sid, status: rec.status, parkedMs: Date.now() - (job.parked?.since ?? Date.now()), checks: job.parked?.checks });
      job.state = 'processing'; job.stateReason = null; job.timings.processingSince = Date.now();
      await save(job);
      const transferred = this.running.get(sid)?.release;
      this.running.delete(sid);
      return this.run(sid, transferred);
    } catch (e) {
      if (e?.name !== 'AbortError') this.log('parked_check_error', { sid, message: String(e?.message ?? e).slice(0, 200) });
      return this.jobs.get(sid) ?? job;
    } finally {
      const entry = this.running.get(sid);
      if (entry?.abort === abort) { this.running.delete(sid); if (entry.release) entry.release(); }
      this.emit(sid);
    }
  }

  /**
   * The page's own triggers (the user returns to the tab, the timer while the page is visible): re-read every
   * parked job not read within `minAgeMs`. A job whose session was lost waits for page open or the button.
   */
  async checkParkedAll({ minAgeMs = PARKED_RECHECK_MS } = {}) {
    const due = [...this.jobs.values()].filter((j) => isRecheckable(j) && !j.localDeleted && !j.serverDeleted && !j.authLost && !this.running.has(j.sessionId));
    if (!due.length || !this.hasConsent() || !(await this.hasPermission())) return [];
    if (!(await this.auth.status()).hasAccount) return [];
    return Promise.all(due.map((j) => this.checkParked(j.sessionId, { minAgeMs })));
  }

  /** DELETE the server copy (soft-delete + erasure on the server); the local files stay. */
  async deleteOnServer(sid) {
    const job = this.jobs.get(sid);
    if (!job?.recordingId) throw new Error('This recording has no copy on IronMemo.');
    if (this.running.has(sid) || RESUMABLE.has(job.state)) throw new Error('Finish or cancel the upload first.');
    try { await this.api.del(PATHS.recording(job.recordingId)); }
    catch (e) { if (!(e instanceof ApiError && e.status === 404)) throw e; }
    job.serverDeleted = { at: Date.now(), reason: 'user' }; job.meetingPage = null;
    await ledger.putJob(job); this.jobs.set(sid, job); this.emit(sid);
    this.log('server_deleted', { sid, recordingId: job.recordingId });
    return job;
  }

  /** Ask the server for an export (srt/vtt/txt/json), download it, store export.<fmt> next to the audio. */
  async exportTranscript(sid, format) {
    const job = this.jobs.get(sid);
    if (!job?.recordingId || job.state !== 'completed') throw new Error('The transcript is not ready yet.');
    if (job.serverDeleted) throw new Error('The server copy was deleted; exports are rendered on the server.');
    if (this.running.has(sid)) throw new Error('Busy with this recording — try again in a moment.');
    const abort = new AbortController();
    this.running.set(sid, { abort, release: null });
    const save = async (j) => { this.jobs.set(sid, j); await ledger.putJob(j); this.emit(sid); };
    job.transcript = { ...(job.transcript ?? {}), exports: { ...(job.transcript?.exports ?? {}), [format]: { state: 'running', at: Date.now() } } };
    await save(job);
    try {
      const dir = await this.sessionDir(sid);
      // Speaker prefixes only when the transcript names speakers: with `speakers []` the server renders
      // «Unknown: …» on every cue (measured on production 2026-09-13, export fd5fd06c).
      const includeSpeakers = (job.transcript?.speakers ?? 0) > 0;
      const rec = await requestExport({ api: this.api, dir, job, format, log: this.log, signal: abort.signal, isOriginAllowed: (o) => this.isOriginAllowed(o), includeSpeakers });
      job.transcript.exports[format] = rec;
      await save(job);
      return rec;
    } catch (e) {
      job.transcript.exports[format] = { state: 'error', lastError: errInfo(e), at: Date.now() };
      await save(job);
      this.log('export_failed', { sid, format, kind: e.kind ?? e.name, status: e.status ?? null, code: e.code ?? null });
      throw e;
    } finally {
      this.running.delete(sid);
      this.emit(sid);
    }
  }

  async sessionDir(sid) {
    const root = await navigator.storage.getDirectory();
    const sessions = await root.getDirectoryHandle('sessions');
    return sessions.getDirectoryHandle(sid);
  }
}
