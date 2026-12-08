// The signal fences continuations after a timeout. Browser calls themselves
// are not cancellable, so callers must also clean up any late-created page.
export async function withRequestDeadline(operation, ms, label, { extendWhile, extensionMs } = {}) {
  const controller = new AbortController();
  let timer;
  const deadline = new Promise((_, reject) => {
    const abort = totalMs => {
      const error = Object.assign(new Error(`${label} timed out after ${totalMs}ms`), {
        code: 'request_timeout', statusCode: 503,
      });
      controller.abort(error);
      reject(error);
    };
    timer = setTimeout(() => {
      if (extensionMs > 0 && extendWhile?.()) {
        timer = setTimeout(() => abort(ms + extensionMs), extensionMs);
      } else {
        abort(ms);
      }
    }, ms);
  });
  try {
    return await Promise.race([operation(controller.signal), deadline]);
  } finally {
    clearTimeout(timer);
  }
}
