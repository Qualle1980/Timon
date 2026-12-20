#!/usr/bin/env python3
"""
Read-only IMAP reader of the mail module (`orchestrator/src/plugins-bundled/mail/`).

Standard library only. It reads ONE JSON object from stdin (host, port, user, password, days, limit, timeout) and
writes ONE JSON line to stdout. The password never leaves stdin: it is not an argument, not in the environment, not
printed. The mailbox is only ever EXAMINEd (read-only) and messages are only fetched with BODY.PEEK, so nothing is
marked as read, moved, deleted or sent. Only the first bytes of a message are fetched, so attachments are never
downloaded; only text parts are decoded; HTML is reduced to text; nothing is loaded from the network and no link
is opened.

Answer: {"ok": true, "messages": [{"id", "from", "subject", "at", "bulk", "snippet"}]}
     or {"ok": false, "code": "..."} with code one of bad_input, connect_failed, timeout, login_refused, protocol.
"""
import imaplib
import json
import re
import socket
import ssl
import sys
import time
from email import policy
from email.parser import BytesParser
from email.utils import parseaddr, parsedate_to_datetime
from html.parser import HTMLParser

SNIPPET_MAX = 500
# The start of a message is enough: headers, and the first text part of any normal mail.
PEEK_BYTES = 40000
LIMIT_MAX = 100
DAYS_MAX = 60
DEADLINE_SECONDS = 120
MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
LOOPBACK = {'127.0.0.1', '::1', 'localhost'}
CONTROL = re.compile(r'[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]')


class TextOnly(HTMLParser):
    """HTML to plain text. Scripts, styles and the head are dropped; nothing is fetched."""

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.parts = []
        self.skip = 0

    def handle_starttag(self, tag, attrs):
        if tag in ('script', 'style', 'head', 'title'):
            self.skip += 1
        elif tag in ('br', 'p', 'div', 'tr', 'li', 'h1', 'h2', 'h3'):
            self.parts.append(' ')

    def handle_endtag(self, tag):
        if tag in ('script', 'style', 'head', 'title') and self.skip > 0:
            self.skip -= 1

    def handle_data(self, data):
        if self.skip == 0:
            self.parts.append(data)


def html_to_text(html):
    parser = TextOnly()
    try:
        parser.feed(html)
        parser.close()
    except Exception:
        pass
    return ''.join(parser.parts)


def tidy(text, limit):
    return re.sub(r'\s+', ' ', CONTROL.sub(' ', text or '')).strip()[:limit]


def fail(code):
    print(json.dumps({'ok': False, 'code': code}))
    sys.exit(0)


def part_text(msg):
    """The readable start of a message: the plain part, else the HTML part reduced to text. Never an attachment."""
    for kind in ('plain', 'html'):
        for part in msg.walk() if msg.is_multipart() else [msg]:
            if part.get_content_maintype() != 'text' or part.get_content_subtype() != kind:
                continue
            if part.get_content_disposition() == 'attachment':
                continue
            try:
                body = part.get_content()
            except Exception:
                # A cut base64 or an unknown charset: decode what there is.
                try:
                    body = (part.get_payload(decode=True) or b'').decode('utf-8', 'replace')
                except Exception:
                    continue
            if not isinstance(body, str):
                continue
            text = html_to_text(body) if kind == 'html' else body
            if tidy(text, 10):
                return tidy(text, SNIPPET_MAX)
    return ''


def header(msg, name):
    try:
        value = msg.get(name)
        return '' if value is None else str(value)
    except Exception:
        return ''


def describe(uid_key, raw):
    msg = BytesParser(policy=policy.default).parsebytes(raw)
    name, address = parseaddr(header(msg, 'From'))
    sender = tidy(f'{name} <{address}>' if name and address else (address or name), 200)
    at = None
    try:
        at = int(parsedate_to_datetime(header(msg, 'Date')).timestamp() * 1000)
    except Exception:
        pass
    precedence = header(msg, 'Precedence').strip().lower()
    bulk = bool(header(msg, 'List-Unsubscribe').strip()) or precedence in ('bulk', 'list', 'junk')
    return {
        'id': uid_key,
        'from': sender,
        'subject': tidy(header(msg, 'Subject'), 200),
        'at': at,
        'bulk': bulk,
        'snippet': part_text(msg),
    }


def main():
    try:
        request = json.loads(sys.stdin.read())
        host = str(request['host']).strip()
        port = int(request['port'])
        user = str(request['user'])
        password = str(request['password'])
        days = max(1, min(int(request.get('days', 14)), DAYS_MAX))
        limit = max(1, min(int(request.get('limit', 50)), LIMIT_MAX))
        timeout = max(3, min(int(request.get('timeout', 30)), 120))
        tls = request.get('tls', True) is not False
    except Exception:
        fail('bad_input')
    if not host or not user or not password or not 0 < port < 65536:
        fail('bad_input')
    # Plain text is for a stand-in server on this machine, never for a mail login that leaves it.
    if not tls and host.lower() not in LOOPBACK:
        fail('bad_input')

    deadline = time.monotonic() + DEADLINE_SECONDS
    box = None
    try:
        if tls:
            box = imaplib.IMAP4_SSL(host, port, ssl_context=ssl.create_default_context(), timeout=timeout)
        else:
            box = imaplib.IMAP4(host, port, timeout=timeout)
        try:
            box.login(user, password)
        except imaplib.IMAP4.error:
            fail('login_refused')
        # EXAMINE: the mailbox cannot be changed through this connection.
        status, _ = box.select('INBOX', readonly=True)
        if status != 'OK':
            fail('protocol')
        validity = b'0'
        try:
            _, found = box.response('UIDVALIDITY')
            if found and found[0]:
                validity = found[0]
        except Exception:
            pass
        since = time.gmtime(time.time() - days * 86400)
        date = f'{since.tm_mday:02d}-{MONTHS[since.tm_mon - 1]}-{since.tm_year}'
        status, data = box.uid('SEARCH', None, 'SINCE', date)
        if status != 'OK':
            fail('protocol')
        uids = (data[0] or b'').split()[-limit:]
        messages = []
        for uid in reversed(uids):
            if time.monotonic() > deadline:
                break
            status, chunk = box.uid('FETCH', uid, f'(BODY.PEEK[]<0.{PEEK_BYTES}>)')
            if status != 'OK' or not chunk or not isinstance(chunk[0], tuple):
                continue
            try:
                key = f'{validity.decode("ascii", "replace")}:{uid.decode("ascii", "replace")}'
                messages.append(describe(key, chunk[0][1]))
            except Exception:
                continue
        print(json.dumps({'ok': True, 'messages': messages}, ensure_ascii=False))
    except (socket.timeout, TimeoutError):
        fail('timeout')
    except (OSError, ssl.SSLError):
        fail('connect_failed')
    except imaplib.IMAP4.error:
        fail('protocol')
    finally:
        if box is not None:
            try:
                box.logout()
            except Exception:
                pass


if __name__ == '__main__':
    sys.stdout.reconfigure(encoding='utf-8')
    main()
