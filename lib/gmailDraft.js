// Builds a plain RFC 2822 MIME message (no external mail library — matches
// this codebase's existing style of calling external HTTP APIs with plain
// fetch rather than adding an SDK, e.g. lib/resendClient.js) and creates a
// Gmail DRAFT (never sends) via the Gmail API's users.drafts.create. The
// draft lands in the connected mailbox for a human to review, edit, and
// send manually — this file has no send capability at all, by design.

function wrapBase64(b64) {
  // RFC 2045 recommends wrapping base64 body content at 76 chars/line.
  // Not required by Gmail's API, but keeps the raw MIME message well-formed
  // if it's ever inspected directly (e.g. "Show original" in Gmail).
  return b64.replace(/(.{76})/g, '$1\r\n');
}

function encodeHeaderValue(value) {
  // Plain ASCII today (names/amounts/periods) — RFC 2047 encoding is only
  // needed for non-ASCII header values, which this feature never produces.
  return String(value || '');
}

export function buildMimeMessage({ to, cc, subject, bodyText, attachment }) {
  const boundary = `boundary_${Date.now()}_${Math.random().toString(36).slice(2)}`;
  const headers = [
    // Both conditional: the recipient defaults to blank per spec (the admin
    // fills it in directly in Gmail before sending) and a blank header must
    // be omitted entirely, not emitted empty, so the draft still opens
    // cleanly in Gmail's compose view with nothing to parse as malformed.
    ...(to ? [`To: ${encodeHeaderValue(to)}`] : []),
    ...(cc ? [`Cc: ${encodeHeaderValue(cc)}`] : []),
    `Subject: ${encodeHeaderValue(subject)}`,
    'MIME-Version: 1.0',
    `Content-Type: multipart/mixed; boundary="${boundary}"`,
  ];

  const parts = [
    `--${boundary}`,
    'Content-Type: text/plain; charset="UTF-8"',
    'Content-Transfer-Encoding: 7bit',
    '',
    bodyText,
    '',
  ];

  if (attachment) {
    parts.push(
      `--${boundary}`,
      `Content-Type: ${attachment.contentType}; name="${attachment.filename}"`,
      `Content-Disposition: attachment; filename="${attachment.filename}"`,
      'Content-Transfer-Encoding: base64',
      '',
      wrapBase64(attachment.base64),
      '',
    );
  }

  parts.push(`--${boundary}--`);

  return [...headers, '', ...parts].join('\r\n');
}

export async function createGmailDraft({ accessToken, to, cc, subject, bodyText, attachment }) {
  const raw = buildMimeMessage({ to, cc, subject, bodyText, attachment });
  const rawB64Url = Buffer.from(raw, 'utf8').toString('base64url');

  const resp = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/drafts', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ message: { raw: rawB64Url } }),
  });
  const json = await resp.json().catch(() => ({}));
  if (!resp.ok || !json.id) {
    throw new Error(`Gmail draft creation failed: ${json.error?.message || resp.status}`);
  }
  return { draftId: json.id, messageId: json.message?.id || null };
}
