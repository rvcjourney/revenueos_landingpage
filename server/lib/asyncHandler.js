import { Router } from 'express';

// Express 4 does NOT automatically forward a rejected promise from an async
// route handler to the error-handling middleware — an unguarded `await`
// that throws just becomes an unhandled rejection (the request hangs with
// no response, and the error never reaches server/index.js's global error
// handler). wrapHandler() fixes that for one handler by catching the
// returned promise's rejection and forwarding it to next(err); a plain
// synchronous handler that throws is already caught by Express 4 itself, so
// wrapping it here is a harmless no-op, not a behavior change.
export function wrapHandler(fn) {
  return function wrapped(req, res, next) {
    Promise.resolve(fn(req, res, next)).catch(next);
  };
}

const WRAPPED_METHODS = ['get', 'post', 'put', 'patch', 'delete'];

// Drop-in replacement for express.Router(): every handler registered via
// .get/.post/.put/.patch/.delete on the returned router is automatically
// run through wrapHandler() — including any middleware passed before the
// final handler (e.g. multer's upload.array(...)/upload.single(...), used
// by generate.js and pseoRoutes.js — harmless to wrap, since a plain
// middleware that just calls next() itself never rejects). This gives every
// route in every file that switches to createRouter() automatic error
// forwarding with a one-line change per file, instead of hand-wrapping each
// individual route handler.
export function createRouter() {
  const router = Router();
  for (const method of WRAPPED_METHODS) {
    const original = router[method].bind(router);
    router[method] = (path, ...handlers) => original(path, ...handlers.map(wrapHandler));
  }
  return router;
}
