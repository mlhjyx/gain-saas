// Loaded only in the candidate child, before the built Nest entrypoint.
// Let the kernel select the port and report it over the private fork IPC.
import { tracingChannel } from 'node:diagnostics_channel';
import { Socket } from 'node:net';

tracingChannel('net.server.listen').asyncEnd.subscribe(({ server }) => {
  server.once('listening', () => process.send(server.address()));
});

// Prisma uses its native private PostgreSQL socket. Node networking is
// unnecessary unless the outer test supplied an exact paired API address.
// Intercept before host lookup. The socket diagnostic alone omits the target.
const port = process.env.CANDIDATE_ENGINE_PORT;
const connect = Socket.prototype.connect;
Socket.prototype.connect = function (...args) {
  const options = Array.isArray(args[0]) ? args[0][0] : args[0];
  if (!port || options?.host !== '127.0.0.1' || String(options.port) !== port ||
      options.path != null || options.lookup != null) {
    console.error('Unexpected outbound connection from candidate');
    process.exit(1);
  }
  return Reflect.apply(connect, this, args);
};
process.once('disconnect', () => process.exit(1));
