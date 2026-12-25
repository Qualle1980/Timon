#!/usr/bin/env python3
"""
Read-only IMAP reader of the mail module (`orchestrator/src/plugins-bundled/mail/`).

Standard library only. It reads ONE JSON object from stdin (host, port, user, password, days, limit, timeout) and
writes ONE JSON line to stdout. The password never leaves stdin: it is not an argument, not in the environment, not
printed. The mailbox is only ever EXAMINEd (read-only) and messages are only fetched with BODY.PEEK, so nothing is
marked as read, moved, deleted or sent. Only the first bytes of a message are fetched, so attachments are never
downloaded; only text parts are decoded; HTML is reduced to text; nothing is loaded from the network and no link
is opened. The one exception is the person's own request for the attachments of ONE message (the modes below).

Answer: {"ok": true, "messages": [{"id", "from", "subject", "at", "bulk", "snippet", "message_id"}]}
     or {"ok": false, "code": "..."} with code one of bad_input, connect_failed, timeout, login_refused, protocol.

With "mode": "read" and "id": "<uidvalidity>:<uid>" it reads that ONE message instead (the same read-only rules):
the cleaned text up to "max_chars" (at most 20000) and the few headers an answer needs. The id is refused with
"message_gone" when the mailbox's UIDVALIDITY changed, because the number then names another message.
Answer: {"ok": true, "text", "truncated", "headers": {"from", "reply_to", "message_id", "references", "subject", "to"}}

With "whole": true as well it reads the text to its end for the person's own page: all text parts in their order, up to
1000000 characters. "truncated" also says so when the message was longer than what is fetched at all.

With "mode": "attachments" and "id" it lists the files of that ONE message (the same read-only rules):
Answer: {"ok": true, "attachments": [{"id", "name", "size", "type", "inline"}]} where "id" is the place in the list.
With "mode": "attachment", "id" and "part" (that place) it returns that one file, decoded, as base64 in "data", at most
25 MB; a bigger one (whatever the header says: the real length counts) is {"ok": false, "code": "too_large"}.
Nothing in an attachment is ever opened, run or interpreted here.
"""
import base64
import imaplib
import json
import re
import socket
import ssl
import sys
import time
from email import policy
from email.parser import BytesParser
from email.utils import getaddresses, parseaddr, parsedate_to_datetime
from html.parser import HTMLParser

SNIPPET_MAX = 500
# The start of a message is enough: headers, and the first text part of any normal mail.
PEEK_BYTES = 40000
# One message read on demand: more of it, still a cut-off (an attachment is never decoded).
READ_PEEK_BYTES = 300000
READ_CHARS_MAX = 20000
# The whole text for the person's page. The text comes before the attachments, so a big attachment is cut, not the text.
WHOLE_PEEK_BYTES = 8000000
WHOLE_CHARS_MAX = 1000000
# A whole message for its attachments: a 25 MB file is about 35 MB as base64 lines, plus the text. A message that fills
# this is "too large", never a cut file.
ATTACHMENT_PEEK_BYTES = 40000000
ATTACHMENT_MAX = 25 * 1024 * 1024
ATTACHMENTS_LISTED_MAX = 100
LIMIT_MAX = 100
DAYS_MAX = 60
DEADLINE_SECONDS = 120
MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
LOOPBACK = {'127.0.0.1', '::1', 'localhost'}
CONTROL = re.compile(r'[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]')


class TextOnly(HTMLParser):
    """HTML to plain text. Scripts, styles and the head are dropped; nothing is fetched."""

    def __init__(self, gap=' '):
        super().__init__(convert_charrefs=True)
        self.parts = []
        self.skip = 0
        self.gap = gap

    def handle_starttag(self, tag, attrs):
        if tag in ('script', 'style', 'head', 'title'):
            self.skip += 1
        elif tag in ('br', 'p', 'div', 'tr', 'li', 'h1', 'h2', 'h3'):
            self.parts.append(self.gap)

    def handle_endtag(self, tag):
        if tag in ('script', 'style', 'head', 'title') and self.skip > 0:
            self.skip -= 1

    def handle_data(self, data):
        if self.skip == 0:
            self.parts.append(data)


def html_to_text(html, gap=' '):
    parser = TextOnly(gap)
    try:
        parser.feed(html)
        parser.close()
    except Exception:
        pass
    return ''.join(parser.parts)


def tidy(text, limit):
    return re.sub(r'\s+', ' ', CONTROL.sub(' ', text or '')).strip()[:limit]


def tidy_block(text, limit):
    """Keeps the line breaks (a reply needs them), drops control characters, at most two empty lines in a row."""
    text = CONTROL.sub(' ', (text or '').replace('\r\n', '\n').replace('\r', '\n'))
    text = re.sub(r'[ \t]+\n', '\n', text)
    text = re.sub(r'\n{3,}', '\n\n', text).strip()
    return text[:limit], len(text) > limit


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
        'message_id': tidy(header(msg, 'Message-ID'), 300),
    }


def addresses(msg, name):
    """Every address of a header (it may hold several), without display names."""
    try:
        values = [str(v) for v in msg.get_all(name, [])]
        return [a.strip() for _, a in getaddresses(values) if a.strip()]
    except Exception:
        return []


def full_text(msg, limit):
    """The readable text of a message with its line breaks: the plain part, else the HTML part reduced to text."""
    for kind in ('plain', 'html'):
        for part in msg.walk() if msg.is_multipart() else [msg]:
            if part.get_content_maintype() != 'text' or part.get_content_subtype() != kind:
                continue
            if part.get_content_disposition() == 'attachment':
                continue
            try:
                body = part.get_content()
            except Exception:
                try:
                    body = (part.get_payload(decode=True) or b'').decode('utf-8', 'replace')
                except Exception:
                    continue
            if not isinstance(body, str):
                continue
            text = html_to_text(body, '\n') if kind == 'html' else body
            cut, truncated = tidy_block(text, limit)
            if cut:
                return cut, truncated
    return '', False


def leaf_text(part):
    """One text part as plain text with its line breaks; empty for an attachment or anything that is no text."""
    if part.get_content_maintype() != 'text' or part.get_content_disposition() == 'attachment':
        return ''
    try:
        body = part.get_content()
    except Exception:
        try:
            body = (part.get_payload(decode=True) or b'').decode('utf-8', 'replace')
        except Exception:
            return ''
    if not isinstance(body, str):
        return ''
    if part.get_content_subtype() == 'html':
        # A line break in the HTML source is only a space; the tags say where a line ends.
        return html_to_text(re.sub(r'\s+', ' ', body), '\n')
    return body


def whole_parts(msg):
    """The parts to show, in order: of alternatives one, of everything else each. A forwarded file stays an attachment."""
    if msg.get_content_maintype() != 'multipart':
        text = '' if msg.get_content_maintype() == 'message' else leaf_text(msg)
        return [(msg, text)] if tidy(text, 1) else []
    children = [c for c in msg.iter_parts()]
    if msg.get_content_subtype() != 'alternative':
        return [found for child in children for found in whole_parts(child)]
    options = [found for found in (whole_parts(child) for child in children) if found]
    if not options:
        return []
    first = options[0]
    size = len(tidy(' '.join(t for _, t in first), WHOLE_CHARS_MAX))
    # "Please open this mail in a browser": the plain version is only a stub, the text is in the other one.
    for other in options[1:]:
        if size < 300 and len(tidy(' '.join(t for _, t in other), WHOLE_CHARS_MAX)) > 3 * size:
            return other
    return first


def last_leaf(msg):
    while msg.is_multipart() and msg.get_payload():
        msg = msg.get_payload()[-1]
    return msg


def whole_text(msg, limit, fetched_all):
    found = whole_parts(msg)
    text, truncated = tidy_block('\n\n'.join(t for _, t in found), limit)
    # The fetch ended inside the last part it reached: only when that part is text, text is missing.
    if not fetched_all:
        end = last_leaf(msg)
        truncated = truncated or not found or any(part is end for part, _ in found)
    return text, truncated


def describe_full(raw, limit, whole=False):
    msg = BytesParser(policy=policy.default).parsebytes(raw)
    if whole:
        text, truncated = whole_text(msg, limit, len(raw) < WHOLE_PEEK_BYTES)
    else:
        text, truncated = full_text(msg, limit) if limit > 0 else ('', False)
    sender = addresses(msg, 'From')
    return {
        'ok': True,
        'text': text,
        'truncated': truncated,
        'headers': {
            'from': sender[0] if sender else '',
            'reply_to': addresses(msg, 'Reply-To'),
            'message_id': tidy(header(msg, 'Message-ID'), 300),
            'references': tidy(header(msg, 'References'), 2000),
            'subject': tidy(header(msg, 'Subject'), 200),
            'to': [tidy(a, 254) for a in addresses(msg, 'To')[:50]],
        },
    }


def parse_request():
    try:
        request = json.loads(sys.stdin.read())
        host = str(request['host']).strip()
        port = int(request['port'])
        user = str(request['user'])
        password = str(request['password'])
        timeout = max(3, min(int(request.get('timeout', 30)), 120))
        tls = request.get('tls', True) is not False
    except Exception:
        fail('bad_input')
    if not host or not user or not password or not 0 < port < 65536:
        fail('bad_input')
    # Plain text is for a stand-in server on this machine, never for a mail login that leaves it.
    if not tls and host.lower() not in LOOPBACK:
        fail('bad_input')
    return request, host, port, user, password, timeout, tls


def open_inbox(host, port, user, password, timeout, tls):
    """Logs in and EXAMINEs the inbox: the mailbox cannot be changed through this connection."""
    if tls:
        box = imaplib.IMAP4_SSL(host, port, ssl_context=ssl.create_default_context(), timeout=timeout)
    else:
        box = imaplib.IMAP4(host, port, timeout=timeout)
    try:
        box.login(user, password)
    except imaplib.IMAP4.error:
        try:
            box.logout()
        except Exception:
            pass
        fail('login_refused')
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
    return box, validity.decode('ascii', 'replace')


def read_one(box, validity, request):
    """One message by "validity:uid": refused when the validity is another one (the number then names another message)."""
    try:
        want_validity, want_uid = str(request['id']).split(':')
        if not (want_validity.isdigit() and want_uid.isdigit()):
            raise ValueError
        whole = request.get('whole') is True
        limit = max(0, min(int(request.get('max_chars', READ_CHARS_MAX)), WHOLE_CHARS_MAX if whole else READ_CHARS_MAX))
    except Exception:
        fail('bad_input')
    if want_validity != validity:
        fail('message_gone')
    status, chunk = box.uid('FETCH', want_uid, f'(BODY.PEEK[]<0.{WHOLE_PEEK_BYTES if whole else READ_PEEK_BYTES}>)')
    if status != 'OK' or not chunk or not isinstance(chunk[0], tuple):
        fail('message_gone')
    print(json.dumps(describe_full(chunk[0][1], limit, whole), ensure_ascii=False))


def part_bytes(part):
    """The decoded content of one file part; for a nested message, the message itself. None when it cannot be decoded."""
    try:
        if part.get_content_maintype() == 'message':
            inner = part.get_payload()
            inner = inner[0] if isinstance(inner, list) and inner else None
            return inner.as_bytes() if inner is not None else None
        return part.get_payload(decode=True) or b''
    except Exception:
        return None


def attachment_parts(msg):
    """The files of a message in a fixed order (the place in this list is their id): every leaf that is not the text."""
    leaves = []

    def walk(part):
        if part.get_content_maintype() == 'multipart':
            for child in part.iter_parts():
                walk(child)
        else:
            leaves.append(part)

    walk(msg)
    files = []
    for part in leaves:
        try:
            name = part.get_filename()
            disposition = part.get_content_disposition()
        except Exception:
            name, disposition = None, None
        if part.get_content_maintype() == 'text' and disposition != 'attachment' and not name:
            continue
        files.append(part)
    return files


def attachment_info(index, part):
    data = part_bytes(part)
    try:
        name = part.get_filename() or ''
    except Exception:
        name = ''
    try:
        inline = part.get_content_disposition() == 'inline' or (
            part.get_content_disposition() is None and bool(header(part, 'Content-ID').strip()))
    except Exception:
        inline = False
    return {
        'id': str(index),
        'name': tidy(str(name), 255),
        'size': None if data is None else len(data),
        'type': tidy(part.get_content_type(), 100).lower(),
        'inline': inline,
    }


def whole_message(box, validity, request):
    """The parsed message of "validity:uid" for its attachments; refuses a renumbered mailbox and a message that does not fit."""
    try:
        want_validity, want_uid = str(request['id']).split(':')
        if not (want_validity.isdigit() and want_uid.isdigit()):
            raise ValueError
    except Exception:
        fail('bad_input')
    if want_validity != validity:
        fail('message_gone')
    status, chunk = box.uid('FETCH', want_uid, f'(BODY.PEEK[]<0.{ATTACHMENT_PEEK_BYTES}>)')
    if status != 'OK' or not chunk or not isinstance(chunk[0], tuple):
        fail('message_gone')
    raw = chunk[0][1]
    if len(raw) >= ATTACHMENT_PEEK_BYTES:
        fail('too_large')
    return BytesParser(policy=policy.default).parsebytes(raw)


def list_attachments(box, validity, request):
    msg = whole_message(box, validity, request)
    files = attachment_parts(msg)[:ATTACHMENTS_LISTED_MAX]
    print(json.dumps({'ok': True, 'attachments': [attachment_info(i, p) for i, p in enumerate(files)]}, ensure_ascii=False))


def one_attachment(box, validity, request):
    try:
        part_text = str(request['part'])
        if not part_text.isdigit() or len(part_text) > 4:
            raise ValueError
        index = int(part_text)
    except Exception:
        fail('bad_input')
    msg = whole_message(box, validity, request)
    files = attachment_parts(msg)[:ATTACHMENTS_LISTED_MAX]
    if index >= len(files):
        fail('no_such_part')
    part = files[index]
    data = part_bytes(part)
    if data is None:
        fail('no_such_part')
    # The real length counts, not what a header or a list said.
    if len(data) > ATTACHMENT_MAX:
        fail('too_large')
    info = attachment_info(index, part)
    info.update({'ok': True, 'size': len(data), 'data': base64.b64encode(data).decode('ascii')})
    print(json.dumps(info, ensure_ascii=False))


def main():
    request, host, port, user, password, timeout, tls = parse_request()
    mode = request.get('mode', 'list')
    if mode not in ('list', 'read', 'attachments', 'attachment'):
        fail('bad_input')
    try:
        days = max(1, min(int(request.get('days', 14)), DAYS_MAX))
        limit = max(1, min(int(request.get('limit', 50)), LIMIT_MAX))
    except Exception:
        fail('bad_input')

    deadline = time.monotonic() + DEADLINE_SECONDS
    box = None
    try:
        box, validity = open_inbox(host, port, user, password, timeout, tls)
        if mode == 'read':
            read_one(box, validity, request)
            return
        if mode == 'attachments':
            list_attachments(box, validity, request)
            return
        if mode == 'attachment':
            one_attachment(box, validity, request)
            return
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
                key = f'{validity}:{uid.decode("ascii", "replace")}'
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
