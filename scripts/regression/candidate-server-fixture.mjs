// Loaded only in the candidate child, before the built Nest entrypoint.
// Let the kernel select the port and report it over the private fork IPC.
import { tracingChannel } from 'node:diagnostics_channel';
import { Socket } from 'node:net';

tracingChannel('net.server.listen').asyncEnd.subscribe(({ server }) => {
  server.once('listening', () => process.send(server.address()));
});

// Prisma uses its native private PostgreSQL socket. Node networking is
// permitted only to explicitly supplied synthetic API or SMTP loopback ports.
// Intercept before host lookup. The socket diagnostic alone omits the target.
const ports = [process.env.CANDIDATE_ENGINE_PORT, process.env.CANDIDATE_IDENTITY_SMTP_PORT].filter(Boolean);
const connect = Socket.prototype.connect;
Socket.prototype.connect = function (...args) {
  const options = Array.isArray(args[0]) ? args[0][0] : args[0];
  if (options?.host !== '127.0.0.1' || !ports.includes(String(options.port)) ||
      options.path != null || options.lookup != null) {
    console.error('Unexpected outbound connection from candidate');
    process.exit(1);
  }
  return Reflect.apply(connect, this, args);
};
process.once('disconnect', () => process.exit(1));
