import { createServer, type RequestListener, type Server } from 'node:http';

/** Inbound fixture only. The caller owns the server and closes it in finally. */
export function listenOnLoopback(handle: RequestListener): Server {
  return createServer(handle).listen(0, '127.0.0.1');
}
