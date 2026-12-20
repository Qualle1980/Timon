/** A stand-in IMAP server for tests: records every command, serves fixed messages, speaks just enough of the protocol. */
import { createServer, type Server, type Socket } from 'node:net';
import type { AddressInfo } from 'node:net';
import { once } from 'node:events';

export type FakeImap = { port: number; commands: string[]; close: () => Promise<void> };

export async function startFakeImap(messages: string[], options: { password?: string; hang?: boolean; validity?: number } = {}): Promise<FakeImap> {
  const commands: string[] = [];
  const sockets = new Set<Socket>();
  const server: Server = createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => undefined);
    socket.write('* OK fake ready\r\n');
    if (options.hang) return;
    let buffer = '';
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      let at: number;
      while ((at = buffer.indexOf('\r\n')) >= 0) {
        const line = buffer.slice(0, at);
        buffer = buffer.slice(at + 2);
        const [tag, ...rest] = line.split(' ');
        const command = rest.join(' ');
        // The password is never recorded.
        commands.push(/^LOGIN /i.test(command) ? 'LOGIN' : command);
        const verb = rest[0]?.toUpperCase();
        if (verb === 'CAPABILITY') socket.write(`* CAPABILITY IMAP4rev1\r\n${tag} OK done\r\n`);
        else if (verb === 'LOGIN') {
          if (options.password !== undefined && !command.includes(options.password)) socket.write(`${tag} NO [AUTHENTICATIONFAILED] refused\r\n`);
          else socket.write(`${tag} OK logged in\r\n`);
        } else if (verb === 'EXAMINE') socket.write(`* ${messages.length} EXISTS\r\n* OK [UIDVALIDITY ${options.validity ?? 77}] ok\r\n${tag} OK [READ-ONLY] done\r\n`);
        else if (verb === 'SELECT') socket.write(`${tag} NO this fake refuses a writable mailbox\r\n`);
        else if (verb === 'UID' && rest[1]?.toUpperCase() === 'SEARCH') socket.write(`* SEARCH ${messages.map((_, i) => i + 1).join(' ')}\r\n${tag} OK done\r\n`);
        else if (verb === 'UID' && rest[1]?.toUpperCase() === 'FETCH') {
          const n = Number(rest[2]);
          const body = messages[n - 1] ?? '';
          socket.write(`* ${n} FETCH (UID ${n} BODY[]<0> {${Buffer.byteLength(body)}}\r\n${body})\r\n${tag} OK done\r\n`);
        } else if (verb === 'LOGOUT') { socket.write(`* BYE\r\n${tag} OK bye\r\n`); socket.end(); }
        else socket.write(`${tag} BAD unknown\r\n`);
      }
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    port: (server.address() as AddressInfo).port,
    commands,
    // A socket nobody reads (`hang`) never notices that its client is gone: without this, close() waits for ever.
    close: () => new Promise((done) => { server.close(() => done()); for (const socket of sockets) socket.destroy(); }),
  };
}
