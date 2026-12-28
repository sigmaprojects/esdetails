import path from 'path';
import fs from 'fs';
import * as db from './db.js';
import { findListings, scrapeListings } from './scraper.js';
import { downloadImageToLocal, analyzeLocalImage } from './imageAnalysis.js';

let scanning = false;
let intervalTimer = null;
let startupTimer = null;

const LISTING_CACHE_MS = (parseFloat(process.env.LISTING_CACHE_HOURS) || 24) * 3600_000;
const IMAGE_CACHE_MS   = (parseFloat(process.env.IMAGE_CACHE_DAYS) || 7) * 86400_000;

const CIRCUIT_BREAKER_THRESHOLD = 3;
const BACKOFF_MINUTES = [5, 10, 20, 30];

// ── Helpers ────────────────────────────────────────────────────────────────
function localDateStr(d = new Date()) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function parseTimeToMinutes(timeStr) {
  if (!timeStr || typeof timeStr !== 'string') return null;
  const parts = timeStr.split(':').map(Number);
  if (parts.length < 2 || Number.isNaN(parts[0]) || Number.isNaN(parts[1])) return null;
  return parts[0] * 60 + parts[1];
}

function isTransientAiError(err) {
  if (!err) return false;
  const code = err.code || '';
  if ([
    'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'ENOTFOUND', 'EHOSTUNREACH',
    'EAI_AGAIN', 'ECONNABORTED', 'ERR_CANCELED', 'EPIPE', 'ENETUNREACH',
  ].includes(code)) {
    return true;
  }
  const status = err.response?.status || err.statusCode;
  if (status && [401, 403, 408, 429, 500, 502, 503, 504, 520, 522, 524].includes(status)) {
    return true;
  }
  const msg = (err.message || '').toLowerCase();
  if (msg.includes('timeout') || msg.includes('timed out') || msg.includes('socket') || msg.includes('network') || msg.includes('empty response') || msg.includes('rate limit')) {
    return true;
  }
  return false;
}

// ── AI analysis queue (runs independently from scraping) ───────────────────
const _aiQueue = new Set(); // deduplicated listing URLs
let _aiRunning = false;
let _aiBroadcast = null;
let _aiStopped = false;
let _aiAbortController = null;
let _lastAiActivityAt = 0;
let _aiConsecutiveFailures = 0;
let _aiBackoffStep = 0;
let _aiPausedUntil = 0;
const _imageFailCounts = new Map(); // imageId -> failure count across passes

function _safeBroadcast(fn, payload) {
  if (!fn) return;
  try {
    fn(payload);
  } catch (err) {
    console.error('[Scanner] Broadcast error:', err.message);
  }
}

function _triggerBackoff(broadcast, reason) {
  const mins = BACKOFF_MINUTES[Math.min(_aiBackoffStep, BACKOFF_MINUTES.length - 1)];
  _aiBackoffStep++;
  _aiPausedUntil = Date.now() + mins * 60_000;
  const retryAt = new Date(_aiPausedUntil).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  console.warn(`[AI Queue] ${reason} — pausing ${mins}m (retry at ${retryAt})`);
  _safeBroadcast(broadcast, {
    type: 'scan_progress',
    message: `⚠ ${reason} — pausing ${mins}m before auto-retry (${retryAt})`,
  });
}

async function _drainAiQueue() {
  if (_aiRunning) return;  // already draining
  _aiRunning = true;
  _lastAiActivityAt = Date.now();
  const broadcast = _aiBroadcast || (() => {});

  try {
    while (_aiQueue.size > 0 && !_aiStopped) {
      const initialConfigs = db.getActiveAiConfigs(); // sorted by weight DESC

      if (initialConfigs.length === 0) {
        _safeBroadcast(broadcast, { type: 'scan_progress', message: '⚠ No active AI configs (weight > 0). Skipping analysis.' });
        _aiQueue.clear();
        break;
      }

      // Use concurrency from the highest-weight config
      const concurrency = Math.max(1, initialConfigs[0].ai_concurrency || 1);

      // Snapshot and clear queued listing URLs
      const batchUrls = [..._aiQueue];
      _aiQueue.clear();

      // Collect all unanalyzed images across queued listings (deduplicated by image ID)
      const seenIds = new Set();
      const work = [];
      for (const listingUrl of batchUrls) {
        const unanalyzed = db.getUnanalyzedImages(listingUrl);
        for (const img of unanalyzed) {
          if (!seenIds.has(img.id)) {
            seenIds.add(img.id);
            work.push({ listingUrl, img });
          }
        }
      }

      if (work.length === 0) continue;

      _safeBroadcast(broadcast, {
        type: 'scan_progress',
        message: `🤖 AI queue: ${work.length} image${work.length !== 1 ? 's' : ''} to analyze (concurrency: ${concurrency}, ${initialConfigs.length} config${initialConfigs.length !== 1 ? 's' : ''})`,
      });

      _aiAbortController = new AbortController();
      const batchSignal = _aiAbortController.signal;
      let batchPaused = false;
      let succeededInBatch = 0;
      let failedInBatch = 0;
      let cursor = 0;

      async function worker() {
        while (cursor < work.length && !_aiStopped && !batchPaused) {
          const idx = cursor++;
          const { listingUrl, img } = work[idx];
          _lastAiActivityAt = Date.now();

          // Skip if listing/image was deleted while waiting in the queue
          const currentRow = db.getImageById(img.id);
          if (!currentRow || currentRow.analyzed_at) continue;

          const localPath = path.join(db.IMAGES_DIR, img.local_filename);
          if (!fs.existsSync(localPath)) {
            db.updateAnalysis(img.id, 'ERROR: Image file missing on disk', {});
            _imageFailCounts.delete(img.id);
            _safeBroadcast(broadcast, {
              type: 'scan_progress',
              message: `  ⚠ Skipped image ${idx + 1}/${work.length}: local file missing`,
            });
            continue;
          }

          // Re-read active configs per image so admin edits take effect immediately
          const aiConfigs = db.getActiveAiConfigs();
          if (aiConfigs.length === 0) {
            _safeBroadcast(broadcast, { type: 'scan_progress', message: '⚠ No active AI configs (weight > 0). Stopping batch.' });
            batchPaused = true;
            break;
          }

          let analyzed = false;
          let lastErr = null;

          for (const cfg of aiConfigs) {
            if (_aiStopped || batchPaused) break;
            const maxRetries = Math.max(1, cfg.retry_count || 2);

            for (let attempt = 1; attempt <= maxRetries; attempt++) {
              if (_aiStopped || batchPaused) break;
              _lastAiActivityAt = Date.now();
              try {
                _safeBroadcast(broadcast, {
                  type: 'scan_progress',
                  message: `  🔍 AI analyzing image ${idx + 1}/${work.length} [${cfg.name || 'config#' + cfg.id}]${attempt > 1 ? ` (retry ${attempt}/${maxRetries})` : ''}…`,
                });
                const analysis = await analyzeLocalImage(localPath, {
                  image_scale: String(cfg.image_scale),
                  ai_prompt: cfg.ai_prompt || '',
                  ollama_url: cfg.api_url,
                  ollama_model: cfg.api_model,
                  api_type: cfg.api_type,
                  api_key: cfg.api_key,
                  ai_timeout_seconds: String(cfg.ai_timeout_seconds),
                }, batchSignal);

                _lastAiActivityAt = Date.now();

                // Re-check row still exists before writing
                if (!db.getImageById(img.id)) {
                  analyzed = true;
                  break;
                }

                const analysisMeta = {
                  api: cfg.api_type,
                  model: cfg.api_model,
                  prompt: cfg.ai_prompt || '',
                  url: cfg.api_url || '',
                  config_name: cfg.name || '',
                };
                db.updateAnalysis(img.id, analysis, analysisMeta);
                const itemCount = analysis.split('\n').filter(l => l.trim()).length;
                _safeBroadcast(broadcast, {
                  type: 'image_analyzed',
                  listingUrl,
                  imageId: img.id,
                  analysis,
                  message: `  ✅ AI returned ${itemCount} item${itemCount !== 1 ? 's' : ''} (image ${idx + 1}/${work.length}) [${cfg.name || cfg.api_model}]`,
                });
                analyzed = true;
                succeededInBatch++;
                _aiConsecutiveFailures = 0;
                _aiBackoffStep = 0;
                _aiPausedUntil = 0;
                _imageFailCounts.delete(img.id);
                break; // success, exit retry loop
              } catch (err) {
                _lastAiActivityAt = Date.now();
                if (_aiStopped || batchPaused) break;
                lastErr = err;
                console.error(`[Scanner] Analysis attempt ${attempt}/${maxRetries} failed for image ${img.id} [${cfg.name}]: ${err.message}`);
                if (attempt < maxRetries) {
                  _safeBroadcast(broadcast, {
                    type: 'scan_progress',
                    message: `  ⚠ Attempt ${attempt}/${maxRetries} failed [${cfg.name || cfg.api_model}]: ${err.message}`,
                  });
                }
              }
            }

            if (analyzed || _aiStopped || batchPaused) break;
            if (aiConfigs.length > 1) {
              _safeBroadcast(broadcast, {
                type: 'scan_progress',
                message: `  ⚠ All ${maxRetries} attempts failed for [${cfg.name || cfg.api_model}], trying next config…`,
              });
            }
          }

          if (!analyzed && !_aiStopped && !batchPaused) {
            failedInBatch++;
            _aiConsecutiveFailures++;
            const transient = isTransientAiError(lastErr);
            const fails = (_imageFailCounts.get(img.id) || 0) + 1;
            _imageFailCounts.set(img.id, fails);

            if (_aiConsecutiveFailures >= CIRCUIT_BREAKER_THRESHOLD) {
              batchPaused = true;
              _aiQueue.clear();
              _triggerBackoff(broadcast, `AI backend appears unavailable (${_aiConsecutiveFailures} consecutive failures: ${lastErr?.message || 'unknown error'})`);
              try { _aiAbortController?.abort(new Error('Circuit breaker paused AI queue')); } catch { /* ignore */ }
              break;
            }

            // Permanently mark as ERROR only if it's a non-transient/bad-image error or has repeatedly failed while other images succeed
            const shouldMarkPermanentError =
              (!transient && fails >= 2) ||
              (succeededInBatch > 0 && fails >= 3) ||
              fails >= 8;

            if (shouldMarkPermanentError) {
              const analysisMeta = {
                api: aiConfigs[0].api_type,
                model: aiConfigs[0].api_model,
                prompt: aiConfigs[0].ai_prompt || '',
                url: aiConfigs[0].api_url || '',
                config_name: aiConfigs[0].name || '',
              };
              db.updateAnalysis(img.id, `ERROR: All AI configs failed (${lastErr?.message || 'unknown error'})`, analysisMeta);
              _imageFailCounts.delete(img.id);
              _safeBroadcast(broadcast, {
                type: 'scan_progress',
                message: `  ⚠ All AI configs failed for image ${idx + 1}/${work.length} — marked as error`,
              });
            } else {
              _safeBroadcast(broadcast, {
                type: 'scan_progress',
                message: `  ⚠ Image ${idx + 1}/${work.length} failed (${lastErr?.message || 'unknown error'}) — will retry`,
              });
            }
          }
        }
      }

      await Promise.all(Array.from({ length: Math.min(concurrency, work.length) }, () => worker()));

      if (_aiStopped) {
        _safeBroadcast(broadcast, { type: 'ai_status', status: 'stopped', message: '⏹ AI analysis stopped' });
        break;
      }

      if (batchPaused) {
        break;
      }

      // If every single image in the batch failed (even if fewer than CIRCUIT_BREAKER_THRESHOLD), back off before retrying
      if (failedInBatch > 0 && succeededInBatch === 0) {
        _aiQueue.clear();
        _triggerBackoff(broadcast, `AI batch failed (${failedInBatch} image${failedInBatch !== 1 ? 's' : ''}, 0 succeeded)`);
        break;
      }
    }
  } catch (err) {
    console.error('[AI Queue] Fatal error:', err);
    _safeBroadcast(broadcast, { type: 'scan_progress', message: `⚠ AI queue error: ${err.message}` });
    _triggerBackoff(broadcast, `AI queue error: ${err.message}`);
  } finally {
    _aiRunning = false;
    _aiAbortController = null;
    _lastAiActivityAt = 0;

    if (_aiStopped) {
      _safeBroadcast(broadcast, { type: 'ai_status', status: 'stopped' });
    } else if (_aiPausedUntil > Date.now()) {
      _safeBroadcast(broadcast, { type: 'ai_status', status: 'paused', pausedUntil: new Date(_aiPausedUntil).toISOString() });
    } else {
      _safeBroadcast(broadcast, { type: 'ai_status', status: 'idle' });
    }
  }
}

function enqueueAiAnalysis(listingUrl, broadcast) {
  _aiBroadcast = broadcast;
  _aiQueue.add(listingUrl);
}

export function removeFromAiQueue(urls) {
  for (const url of urls) {
    _aiQueue.delete(url);
  }
}

export function stopAiAnalysis(broadcast) {
  _aiStopped = true;
  _aiPausedUntil = 0;
  _aiQueue.clear();
  try {
    _aiAbortController?.abort(new Error('Stopped by user'));
  } catch { /* ignore */ }
  _safeBroadcast(broadcast, { type: 'ai_status', status: 'stopped', message: '⏹ AI analysis stopped by user' });
}

export function resumeAiAnalysis(broadcast, { auto = false } = {}) {
  _aiStopped = false;
  _aiPausedUntil = 0;
  if (!auto) {
    _aiConsecutiveFailures = 0;
    _aiBackoffStep = 0;
  }
  _aiBroadcast = broadcast;

  // Queue active (non-expired) listings with unanalyzed images first
  const urls = db.listingsWithUnanalyzedActive();
  for (const url of urls) {
    _aiQueue.add(url);
  }

  const total = _aiQueue.size;
  if (total === 0) {
    if (!auto) {
      _safeBroadcast(broadcast, { type: 'ai_status', status: 'idle', message: '✓ No unanalyzed images for active listings' });
    }
    return;
  }

  _safeBroadcast(broadcast, {
    type: 'ai_status',
    status: 'running',
    message: `▶ AI analysis ${auto ? 'auto-resumed' : 'started'} — ${total} listing${total !== 1 ? 's' : ''} queued`,
  });
  _drainAiQueue().catch(err => console.error('[AI Queue] Error:', err));
}

export function isAiRunning() { return _aiRunning && !_aiStopped; }

export function getAiState() {
  const paused = !_aiStopped && !_aiRunning && _aiPausedUntil > Date.now();
  return {
    running: _aiRunning && !_aiStopped,
    stopped: _aiStopped,
    paused,
    pausedUntil: paused ? new Date(_aiPausedUntil).toISOString() : null,
    consecutiveFailures: _aiConsecutiveFailures,
  };
}

// ── Scheduler & Watchdog ───────────────────────────────────────────────────

let _lastFiredDate = null; // tracks the local date string (YYYY-MM-DD) we last fired on

export function startScheduler(scanTime, broadcast, { isStartup = false } = {}) {
  stopScheduler();
  _lastFiredDate = null;

  const scanTimeFromDb = () => db.getSetting('scan_time') || scanTime;

  // Avoid firing immediately on startup or reschedule if today's scan_time has already passed
  const last = db.getSetting('last_scan_at');
  const nowInit = new Date();
  const todayInit = localDateStr(nowInit);
  const initTargetMins = parseTimeToMinutes(scanTimeFromDb());
  const initNowMins = nowInit.getHours() * 60 + nowInit.getMinutes();

  if (initTargetMins !== null && initNowMins > initTargetMins) {
    _lastFiredDate = todayInit;
  } else if (last) {
    const lastDate = new Date(last);
    if (!Number.isNaN(lastDate.getTime()) && localDateStr(lastDate) === todayInit && initTargetMins !== null && initNowMins >= initTargetMins) {
      _lastFiredDate = todayInit;
    }
  }

  console.log(`[Scheduler] Polling every 30s for scan_time=${scanTimeFromDb()}`);

  // Poll every 30 seconds so we never skip a minute and can run AI watchdog checks
  intervalTimer = setInterval(async () => {
    const targetTime = scanTimeFromDb();
    const targetMins = parseTimeToMinutes(targetTime);
    const now = new Date();
    const nowMins = now.getHours() * 60 + now.getMinutes();
    const today = localDateStr(now);

    // 1. Daily scheduled scan
    if (targetMins !== null && nowMins >= targetMins && _lastFiredDate !== today) {
      _lastFiredDate = today;
      console.log(`[Scheduler] Daily scan triggered at ${now.toLocaleString()}`);
      try {
        await runFullScan(broadcast, { autoStartAi: false });
        resumeAiAnalysis(broadcast);
      } catch (err) {
        console.error('[Scheduler] Scan error:', err);
      }
      return;
    }

    // 2. Watchdog: detect stuck AI worker exceeding max configured timeout + 2m grace
    if (_aiRunning && _lastAiActivityAt > 0) {
      const activeConfigs = db.getActiveAiConfigs();
      const maxTimeoutSec = activeConfigs.reduce((m, c) => Math.max(m, c.ai_timeout_seconds || 300), 300);
      const stallLimitMs = (maxTimeoutSec + 120) * 1000;
      if (Date.now() - _lastAiActivityAt > stallLimitMs) {
        console.warn(`[Watchdog] AI worker stalled for >${Math.round(stallLimitMs / 1000)}s — aborting hung request`);
        _safeBroadcast(broadcast, {
          type: 'scan_progress',
          message: '⚠ Watchdog detected stalled AI request — aborting and resetting…',
        });
        _lastAiActivityAt = Date.now();
        try {
          _aiAbortController?.abort(new Error('Watchdog aborted stalled request'));
        } catch { /* ignore */ }
      }
    }

    // 3. Watchdog: auto-resume unanalyzed active listings when AI is idle and backoff elapsed
    if (!_aiRunning && !_aiStopped && !scanning) {
      if (_aiPausedUntil > 0 && Date.now() < _aiPausedUntil) {
        return; // still in backoff cooldown
      }
      const pendingListings = db.listingsWithUnanalyzedActive();
      if (pendingListings.length > 0 && db.getActiveAiConfigs().length > 0) {
        _aiConsecutiveFailures = 0;
        resumeAiAnalysis(broadcast, { auto: true });
      }
    }
  }, 30_000);

  // On actual server startup: scan if never scanned or last scan was >24h ago, else resume any pending AI work
  if (isStartup) {
    if (!last || (Date.now() - new Date(last).getTime()) > 86400_000) {
      startupTimer = setTimeout(async () => {
        try {
          await runFullScan(broadcast, { autoStartAi: true });
        } catch (err) {
          console.error('[Scheduler] Startup scan error:', err);
        }
      }, 5000);
    } else {
      startupTimer = setTimeout(() => {
        if (!_aiStopped && !_aiRunning && !scanning) {
          const pendingListings = db.listingsWithUnanalyzedActive();
          if (pendingListings.length > 0 && db.getActiveAiConfigs().length > 0) {
            console.log(`[Scheduler] Startup recovery: resuming AI for ${pendingListings.length} listing(s)`);
            resumeAiAnalysis(broadcast, { auto: true });
          }
        }
      }, 10_000);
    }
  }
}

export function stopScheduler() {
  if (intervalTimer) clearInterval(intervalTimer);
  if (startupTimer) clearTimeout(startupTimer);
  intervalTimer = null;
  startupTimer = null;
}

export function isScanRunning() { return scanning; }

// ── Full scan (all zipcodes) ───────────────────────────────────────────────
export async function runFullScan(broadcast, { autoStartAi = true } = {}) {
  if (scanning) { _safeBroadcast(broadcast, { type: 'scan_status', status: 'busy' }); return; }
  scanning = true;
  _safeBroadcast(broadcast, { type: 'scan_status', status: 'running' });

  try {
    const zipcodes = db.getAllZipcodes();
    if (!zipcodes.length) {
      _safeBroadcast(broadcast, { type: 'scan_progress', message: 'No zip codes configured' });
      return;
    }

    const settings = db.getAllSettings();
    const maxImages = parseInt(settings.max_images, 10) || 0;

    const totalZips = zipcodes.length;
    for (let zi = 0; zi < totalZips; zi++) {
      const { zipcode, distance } = zipcodes[zi];
      const searchDistance = distance || 10;
      _safeBroadcast(broadcast, { type: 'scan_progress', message: `[Zip ${zi + 1}/${totalZips}] Finding listings near ${zipcode} (${searchDistance} mi)…` });

      let listingUrls;
      try {
        listingUrls = await findListings(zipcode, searchDistance, (d) =>
          _safeBroadcast(broadcast, { type: 'scan_progress', ...d })
        );
      } catch (err) {
        _safeBroadcast(broadcast, { type: 'scan_progress', message: `Error finding listings for ${zipcode}: ${err.message}` });
        continue;
      }
      _safeBroadcast(broadcast, { type: 'scan_progress', message: `[Zip ${zi + 1}/${totalZips}] Found ${listingUrls.length} listings near ${zipcode}` });
      if (!listingUrls.length) continue;

      _safeBroadcast(broadcast, { type: 'scan_progress', message: `Scraping ${listingUrls.length} listing pages…` });

      // Filter out listings that were scraped recently
      const now = Date.now();
      const todayISO = new Date().toISOString().slice(0, 10);
      const staleUrls = listingUrls.filter(url => {
        const meta = db.getListingMeta(url);
        if (!meta || !meta.scraped_at) return true; // never scraped
        // Never re-scrape listings whose end date has passed
        if (meta.end_date && meta.end_date < todayISO) return false;
        // Always re-scrape if address is missing
        if (!meta.address) return true;
        return (now - new Date(meta.scraped_at + 'Z').getTime()) > LISTING_CACHE_MS;
      });
      const cachedPages = listingUrls.length - staleUrls.length;
      if (cachedPages > 0) {
        _safeBroadcast(broadcast, { type: 'scan_progress', message: `  ↳ ${cachedPages} listing page${cachedPages !== 1 ? 's' : ''} still cached (< ${process.env.LISTING_CACHE_HOURS || 24}h), scraping ${staleUrls.length} stale` });
      }

      // Scrape only stale listings — save each to DB as soon as it's scraped,
      // then kick off image download + AI queueing in the background
      const imageDownloadPromises = [];
      try {
        const allowedSaleTypes = (settings.sale_types || '').split(',').map(s => s.trim()).filter(Boolean);
        await scrapeListings(staleUrls, (d) => {
          if (d.message) _safeBroadcast(broadcast, { type: 'scan_progress', message: d.message });

          // Save listing to DB as soon as it's scraped (don't wait for image download/AI)
          if (d.type === 'listing_scraped' && d.listing && !d.listing.error) {
            const listing = d.listing;

            // Skip listings filtered by sale type
            if (listing.filteredType) {
              _safeBroadcast(broadcast, { type: 'scan_progress', message: `  ⏭ Skipped "${listing.title}" (sale type: "${listing.filteredType}")` });
              return;
            }

            // Check ignore words — skip listing entirely if title matches
            const ignoreWords = (settings.ignore_words || '').split(',').map(w => w.trim().toLowerCase()).filter(Boolean);
            if (ignoreWords.length > 0) {
              const titleLower = (listing.title || '').toLowerCase();
              const matched = ignoreWords.find(w => titleLower.includes(w));
              if (matched) {
                _safeBroadcast(broadcast, { type: 'scan_progress', message: `  ⏭ Skipped "${listing.title}" (ignore word: "${matched}")` });
                return;
              }
            }

            const { start_date, end_date } = db.parseDateRange(listing.dates);
            db.upsertListing({
              url: listing.url,
              title: listing.title || '',
              dates: listing.dates || '',
              address: listing.address || '',
              start_date,
              end_date,
            });
            _safeBroadcast(broadcast, { type: 'listing_saved', listingUrl: listing.url, message: `Saved: ${listing.title || listing.url}` });

            // Fire off image download + AI enqueue in the background (don't block next scrape)
            const downloadPromise = downloadListingImages(listing, maxImages, broadcast)
              .then(() => enqueueAiAnalysis(listing.url, broadcast))
              .catch(err => console.error(`[Scanner] Image pipeline error for ${listing.url}: ${err.message}`));
            imageDownloadPromises.push(downloadPromise);
          }
        }, { zipcode, allowedSaleTypes });
      } catch (err) {
        _safeBroadcast(broadcast, { type: 'scan_progress', message: `Scraping error for ${zipcode}: ${err.message}` });
        continue;
      }

      // Wait for all background image downloads to finish before moving to next zip
      await Promise.all(imageDownloadPromises);
    }

    db.setSetting('last_scan_at', new Date().toISOString());
    const totalListings = db.getAllListings().length;
    _safeBroadcast(broadcast, { type: 'scan_complete', message: `Scan complete — ${totalListings} total listings in database` });
  } catch (err) {
    console.error('[Scanner] Fatal scan error:', err);
    _safeBroadcast(broadcast, { type: 'scan_error', message: err.message });
  } finally {
    scanning = false;
    _safeBroadcast(broadcast, { type: 'scan_status', status: 'idle' });
  }

  // Automatically start AI analysis after a scan finishes if user hasn't explicitly stopped AI
  if (autoStartAi && !_aiStopped && !_aiRunning && db.listingsWithUnanalyzedActive().length > 0) {
    resumeAiAnalysis(broadcast, { auto: true });
  }
}

// ── Download images for a single listing ───────────────────────────────────
async function downloadListingImages(listing, maxImages, broadcast) {
  const imgs = maxImages > 0 ? (listing.images || []).slice(0, maxImages) : (listing.images || []);
  const existingByRemote = new Map(
    db.getImagesByListing(listing.url).map(i => [i.remote_url, i])
  );
  const cachedCount = imgs.filter(url => existingByRemote.has(url)).length;
  let newImageCount = 0;
  if (cachedCount > 0) {
    _safeBroadcast(broadcast, { type: 'scan_progress', message: `  ↳ ${cachedCount} image${cachedCount !== 1 ? 's' : ''} already cached` });
  }
  for (const remoteUrl of imgs) {
    const existingImg = existingByRemote.get(remoteUrl);
    if (existingImg) {
      const filePath = path.join(db.IMAGES_DIR, existingImg.local_filename);
      if (fs.existsSync(filePath)) {
        const fileAge = Date.now() - fs.statSync(filePath).mtimeMs;
        if (fileAge < IMAGE_CACHE_MS) continue;
      }
    }
    try {
      const localFilename = await downloadImageToLocal(remoteUrl, db.IMAGES_DIR);
      db.addImage({ listing_url: listing.url, remote_url: remoteUrl, local_filename: localFilename });
      newImageCount++;
    } catch (err) {
      console.error(`[Scanner] Download failed ${remoteUrl}: ${err.message}`);
    }
  }
  if (newImageCount) {
    _safeBroadcast(broadcast, { type: 'scan_progress', message: `  ↳ Downloaded ${newImageCount} new image${newImageCount !== 1 ? 's' : ''} for ${listing.title || listing.url}` });
    _safeBroadcast(broadcast, { type: 'listing_saved', listingUrl: listing.url });
  }
}

// ── Re-analyze a single listing ────────────────────────────────────────────
export async function reanalyzeListing(listingUrl, broadcast) {
  const existingImgs = db.getImagesByListing(listingUrl);
  for (const img of existingImgs) _imageFailCounts.delete(img.id);

  db.clearAnalysisForListing(listingUrl);
  _aiStopped = false;
  _aiPausedUntil = 0;
  _aiConsecutiveFailures = 0;
  _aiBackoffStep = 0;
  _aiBroadcast = broadcast;
  _aiQueue.add(listingUrl);

  const count = db.getUnanalyzedImages(listingUrl).length;
  _safeBroadcast(broadcast, {
    type: 'ai_status',
    status: 'running',
    message: `▶ Re-analyze started for listing (${count} image${count !== 1 ? 's' : ''})`,
  });
  _drainAiQueue().catch(err => console.error('[AI Queue] Error:', err));
}
