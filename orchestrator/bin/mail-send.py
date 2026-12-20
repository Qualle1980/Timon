#!/usr/bin/env python3
"""
Sends ONE answer for the mail module (`orchestrator/src/plugins-bundled/mail/smtp.ts`): one recipient, plain UTF-8
text, no attachment, no other recipient.

Standard library only. It reads ONE JSON object from stdin (host, port, user, password, tls, from_addr, to, subject,
text, in_reply_to, references, timeout). The password never leaves stdin: it is not an argument, not in the
environment, not printed. The connection is encrypted and the server certificate is checked (port 465 from the start,
any other port through STARTTLS, which is required); plain text is only for a stand-in server on this machine.

It writes JSON lines to stdout so that the caller knows how far it got:
  {"event": "begin"}   the program runs and the request is valid
  {"event": "data"}    the next step hands the message to the server: from here on a break leaves it OPEN whether it left
  {"ok": true}         the server accepted the message
  {"ok": false, "code": "..."} with code one of bad_input, connect_failed, timeout, login_refused, protocol,
                       recipient_refused, refused (the server clearly refused the message), unclear.

Header injection is impossible: every value that becomes a header is refused when it holds a line break or a NUL
character, and the message is built with the standard library's own header checks.
"""
import json
import re
import smtplib
import socket
import ssl
import sys
from email.message import EmailMessage
from email.utils import formatdate, make_msgid

LOOPBACK = {'127.0.0.1', '::1', 'localhost'}
ADDRESS = re.compile(r"^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)+$")
MESSAGE_ID = re.compile(r'^<[^<>\s\x00-\x1f\x7f]{1,250}>$')
BAD_HEADER = re.compile(r'[\r\n\x00]')
SUBJECT_MAX = 200
TEXT_MAX = 20000
REFERENCES_MAX = 10


def say(value):
    print(json.dumps(value), flush=True)


def fail(code):
    say({'ok': False, 'code': code})
    sys.exit(0)


def valid_address(value):
    return isinstance(value, str) and len(value) <= 254 and bool(ADDRESS.match(value))


def message_ids(value):
    """The Message-IDs of a header value; anything that is not one is dropped."""
    found = [part for part in str(value or '').split() if MESSAGE_ID.match(part)]
    return found[-REFERENCES_MAX:]


def build(request):
    from_addr = request['from_addr']
    to = request['to']
    subject = str(request['subject'])
    text = str(request['text'])
    if not valid_address(from_addr) or not valid_address(to):
        fail('bad_input')
    if BAD_HEADER.search(subject) or len(subject) > SUBJECT_MAX or not text.strip() or len(text) > TEXT_MAX or '\x00' in text:
        fail('bad_input')
    msg = EmailMessage()
    msg['From'] = from_addr
    msg['To'] = to
    msg['Subject'] = subject
    msg['Date'] = formatdate(localtime=False)
    msg['Message-ID'] = make_msgid(domain=from_addr.rsplit('@', 1)[1])
    reply_to = message_ids(request.get('in_reply_to'))
    if reply_to:
        msg['In-Reply-To'] = reply_to[-1]
        refs = message_ids(request.get('references')) or []
        if reply_to[-1] not in refs:
            refs.append(reply_to[-1])
        msg['References'] = ' '.join(refs[-REFERENCES_MAX:])
    msg.set_content(text.replace('\r\n', '\n'))
    return msg


def main():
    try:
        request = json.loads(sys.stdin.read())
        host = str(request['host']).strip()
        port = int(request['port'])
        user = str(request['user'])
        password = str(request['password'])
        timeout = max(3, min(int(request.get('timeout', 30)), 120))
        tls = request.get('tls', True) is not False
        from_addr = request['from_addr']
        to = request['to']
    except Exception:
        fail('bad_input')
    if not host or not user or not password or not 0 < port < 65536 or BAD_HEADER.search(user + host):
        fail('bad_input')
    if not tls and host.lower() not in LOOPBACK:
        fail('bad_input')
    try:
        msg = build(request)
    except (ValueError, KeyError, TypeError):
        fail('bad_input')
    raw = msg.as_bytes()
    say({'event': 'begin'})

    smtp = None
    stage = 'connect'
    try:
        context = ssl.create_default_context()
        if tls and port == 465:
            smtp = smtplib.SMTP_SSL(host, port, timeout=timeout, context=context)
        else:
            smtp = smtplib.SMTP(host, port, timeout=timeout)
            if tls:
                smtp.ehlo()
                smtp.starttls(context=context)
        try:
            smtp.login(user, password)
        except smtplib.SMTPAuthenticationError:
            fail('login_refused')
        code, _ = smtp.mail(from_addr)
        if code != 250:
            fail('recipient_refused')
        code, _ = smtp.rcpt(to)
        if code not in (250, 251):
            fail('recipient_refused')
        stage = 'data'
        say({'event': 'data'})
        code, _ = smtp.data(raw)
        if code != 250:
            # The server answered the message with a refusal: it did not take it.
            fail('refused')
        say({'ok': True})
    except smtplib.SMTPDataError:
        # The server answered the message with a refusal: it did not take it.
        fail('refused')
    except (smtplib.SMTPRecipientsRefused, smtplib.SMTPSenderRefused):
        fail('recipient_refused')
    except (socket.timeout, TimeoutError):
        fail('unclear' if stage == 'data' else 'timeout')
    except (OSError, smtplib.SMTPException, ssl.SSLError):
        fail('unclear' if stage == 'data' else 'connect_failed')
    finally:
        if smtp is not None:
            try:
                smtp.quit()
            except Exception:
                pass


if __name__ == '__main__':
    sys.stdout.reconfigure(encoding='utf-8')
    main()
