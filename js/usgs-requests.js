/* Polite requests to USGS servers.
   One shared queue spaces requests apart, limits how many run at once, and
   backs off when the server refuses, since USGS rate limits are strict. */
(function (app) {
  "use strict";

  const REQUEST_TIMEOUT_MS = 90000;
  const FIRST_RETRY_WAIT_MS = 8000;   // doubles with every retry of the same tile
  const LONGEST_RETRY_WAIT_MS = 120000;

  /** Shared queue state. All times are milliseconds. */
  const queue = {
    gapMs: 2000,           // current spacing between request starts
    minGapMs: 2000,        // spacing chosen by the user
    maxGapMs: 20000,       // widest spacing after repeated refusals
    concurrency: 1,        // requests allowed at once
    lastStartMs: 0,
    pauseUntilMs: 0,       // cool-down after a refusal
    slowedDown: false,     // a refusal happened during this download
    everSucceeded: false,  // at least one request has worked since the page opened
    blockedByPage: false,  // the page's own security policy blocked a request
    successStreak: 0
  };

  // A hosted preview can forbid outside requests; the browser reports that here.
  document.addEventListener("securitypolicyviolation", function (event) {
    if (String(event.blockedURI || "").includes("nationalmap")) {
      queue.blockedByPage = true;
    }
  });

  /**
   * Reset the queue for a new download.
   * @param {number} paceMs chosen spacing between requests; under one second
   *   means the fast setting, which runs three requests at once.
   */
  function applyPace(paceMs) {
    queue.slowedDown = false;
    queue.minGapMs = queue.gapMs = paceMs;
    queue.concurrency = paceMs < 1000 ? 3 : 1;
    queue.maxGapMs = Math.max(20000, paceMs * 4);
    queue.pauseUntilMs = 0;
  }

  /** Wait for this request's turn: after any cool-down and the minimum gap. */
  async function waitForTurn(abortSignal) {
    for (;;) {
      const now = Date.now();
      const startAt = Math.max(now, queue.pauseUntilMs, queue.lastStartMs + queue.gapMs);
      if (startAt <= now) {
        queue.lastStartMs = now;
        return;
      }
      await app.sleep(startAt - now, abortSignal);
    }
  }

  /**
   * Download one URL through the queue and return its bytes.
   * Retries with growing pauses when the server refuses or drops the request.
   *
   * @param {string} url
   * @param {object} job the download this request belongs to. Uses
   *   job.abortController, job.tilesReused and job.onWait(seconds, nextTry, maxTries, reason).
   * @returns {Promise<ArrayBuffer>}
   * Errors carry .fatal (retrying cannot help) or .unreachable (no connection to USGS).
   */
  async function fetchBuffer(url, job) {
    const jobSignal = job.abortController.signal;
    for (let attempt = 1; ; attempt++) {
      await waitForTurn(jobSignal);

      // Each try has its own controller, so a timeout cancels the try and not the whole job.
      const tryController = new AbortController();
      const cancelTry = function () {
        tryController.abort();
      };
      let timedOut = false;
      let retryWaitMs = 0;
      jobSignal.addEventListener("abort", cancelTry, { once: true });
      const timeout = setTimeout(function () {
        timedOut = true;
        tryController.abort();
      }, REQUEST_TIMEOUT_MS);

      try {
        const response = await fetch(url, { signal: tryController.signal });
        if (!response.ok) {
          const error = new Error("USGS answered HTTP " + response.status);
          // Client errors other than "too many requests" and "timeout" will not improve on retry.
          error.fatal = response.status < 500 && response.status !== 429 && response.status !== 408;
          const retryAfterSeconds = parseFloat(response.headers.get("retry-after"));
          if (retryAfterSeconds > 0) {
            retryWaitMs = retryAfterSeconds * 1000;
          }
          throw error;
        }
        // The image service reports its own errors as JSON with a 200 status.
        if ((response.headers.get("content-type") || "").includes("json")) {
          const body = await response.json();
          const code = (body.error && body.error.code) || 0;
          const error = new Error("USGS error" + (code ? " " + code : "") + ": " + ((body.error && body.error.message) || "no details"));
          error.fatal = code < 500;
          throw error;
        }
        const buffer = await response.arrayBuffer();
        queue.everSucceeded = true;
        queue.lastStartMs = Date.now();
        // After four successes in a row, close the gap back toward the chosen pace.
        if (++queue.successStreak >= 4) {
          queue.successStreak = 0;
          queue.gapMs = Math.max(queue.minGapMs, queue.gapMs * 0.8);
        }
        return buffer;
      } catch (caught) {
        let error = caught;
        if (jobSignal.aborted) {
          throw app.abortError();
        }
        if (error.name === "TypeError" || error.name === "AbortError") {
          await app.sleep(60); // let a blocked-by-page report arrive first
          if (queue.blockedByPage || navigator.onLine === false) {
            const unreachable = new Error("This page cannot reach the USGS server");
            unreachable.unreachable = true;
            throw unreachable;
          }
          error = new Error(timedOut
            ? "USGS did not answer within 90 seconds"
            : "USGS dropped the request without a readable reply (its gateway does this with a 502 when it is throttling or overloaded)");
        }
        queue.lastStartMs = Date.now();
        // Before anything has worked, two tries are enough to conclude USGS is unreachable.
        const maxTries = queue.everSucceeded || job.tilesReused ? 8 : 2;
        if (error.fatal || attempt >= maxTries) {
          if (!queue.everSucceeded && !error.fatal) {
            error.unreachable = true;
          }
          throw error;
        }
        // Back off: a doubling pause with some randomness, and a wider gap from now on.
        retryWaitMs = Math.min(LONGEST_RETRY_WAIT_MS, Math.max(retryWaitMs, FIRST_RETRY_WAIT_MS * Math.pow(2, attempt - 1))) * (0.8 + 0.4 * Math.random());
        queue.successStreak = 0;
        queue.slowedDown = true;
        queue.gapMs = Math.min(queue.maxGapMs, queue.gapMs * 2);
        queue.pauseUntilMs = Math.max(queue.pauseUntilMs, Date.now() + retryWaitMs);
        job.onWait(Math.round((queue.pauseUntilMs - Date.now()) / 1000), attempt + 1, maxTries, error.message);
      } finally {
        clearTimeout(timeout);
        jobSignal.removeEventListener("abort", cancelTry);
      }
    }
  }

  app.usgs = { queue: queue, applyPace: applyPace, fetchBuffer: fetchBuffer };
})(window.SolarLidar = window.SolarLidar || {});
