/** A stand-in SMTP server for tests, on this machine only: records what it was given and can refuse, drop or hang at chosen steps. */
import { createServer, type Server, type Socket } from 'node:net';
import type { AddressInfo } from 'node:net';
import { once } from 'node:events';

export type FakeSmtp = {
  port: number;
  /** Every message the server accepted or was given, raw. */
  messages: string[];
  /** Recipients of each MAIL transaction. */
  recipients: string[][];
  /** Commands in order; a password is never recorded. */
  commands: string[];
  close: () => Promise<void>;
};

export type FakeSmtpOptions = {
  /** Login that is accepted (any when absent). */
  login?: { user: string; password: string };
  rejectRcpt?: boolean;
  /** Answers the end of the message with 554: a clear refusal. */
  refuseData?: boolean;
  /** Closes the connection when the message has arrived, without an answer. */
  dropAfterData?: boolean;
  /** Keeps the connection open and silent when the message has arrived. */
  hangAfterData?: boolean;
};

export async function startFakeSmtp(options: FakeSmtpOptions = {}): Promise<FakeSmtp> {
  const messages: string[] = [];
  const recipients: string[][] = [];
  const commands: string[] = [];
  const sockets = new Set<Socket>();
  const server: Server = createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => undefined);
    socket.write('220 fake ready\r\n');
    let buffer = '';
    let data: string | null = null;
    let rcpt: string[] = [];
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      for (;;) {
        if (data !== null) {
          const end = buffer.indexOf('\r\n.\r\n');
          if (end < 0) return;
          messages.push(`${data}${buffer.slice(0, end + 2)}`);
          buffer = buffer.slice(end + 5);
          data = null;
          if (options.dropAfterData) { socket.destroy(); return; }
          if (options.hangAfterData) return;
          socket.write(options.refuseData ? '554 refused\r\n' : '250 queued\r\n');
          continue;
        }
        const at = buffer.indexOf('\r\n');
        if (at < 0) return;
        const line = buffer.slice(0, at);
        buffer = buffer.slice(at + 2);
        const verb = line.split(' ')[0]!.toUpperCase();
        commands.push(verb === 'AUTH' ? 'AUTH' : line);
        if (verb === 'EHLO') socket.write('250-fake\r\n250 AUTH PLAIN\r\n');
        else if (verb === 'AUTH') {
          const given = Buffer.from(line.split(' ')[2] ?? '', 'base64').toString('utf8').split('\0');
          const ok = !options.login || (given[1] === options.login.user && given[2] === options.login.password);
          socket.write(ok ? '235 ok\r\n' : '535 refused\r\n');
        } else if (verb === 'MAIL') { rcpt = []; socket.write('250 ok\r\n'); }
        else if (verb === 'RCPT') {
          if (options.rejectRcpt) socket.write('550 no such user\r\n');
          else { rcpt.push(/<([^>]*)>/.exec(line)?.[1] ?? ''); socket.write('250 ok\r\n'); }
        } else if (verb === 'DATA') { recipients.push(rcpt); data = ''; socket.write('354 go on\r\n'); }
        else if (verb === 'QUIT') { socket.write('221 bye\r\n'); socket.end(); return; }
        else socket.write('250 ok\r\n');
      }
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    port: (server.address() as AddressInfo).port, messages, recipients, commands,
    close: () => new Promise((done) => { server.close(() => done()); for (const socket of sockets) socket.destroy(); }),
  };
}
