/**
 * Spam import recovery, Gmail half. Runs as support@postiz.com at script.google.com.
 *
 * Setup: new project, paste this file, Services (+) > Gmail API (identifier "Gmail").
 * Run recover() and approve the scopes. It schedules itself every minute until the
 * execution log says "done"; running it again resumes where it stopped.
 * Then File > Download > CSV (.csv) on the "originals" sheet of the spreadsheet it logs.
 * retryMissing() looks again for the rows without an original, after deleted mail was restored.
 *
 * One row per forward the import sent to Intercom: the original email it came from
 * (same thread first, then a subject search, then a body phrase search, Spam and Trash
 * included). Each original found is labelled "intercom-recovery" and taken out of Spam
 * or Trash, archived (never into the Inbox), so Gmail stops purging it.
 */

const CONFIG = {
  self: 'support@postiz.com',
  intercomInbound: 'd7n4qsa4@postiz-9183ded888ad.intercom-mail.com',
  // The import ran on 18 Nov 2026 between 02:21 and 02:28 UTC.
  sentAfter: new Date('2026-11-17T00:00:00Z'),
  sentBefore: new Date('2026-11-19T00:00:00Z'),
  label: 'intercom-recovery',
  spreadsheetName: 'Spam import recovery',
  sheetName: 'originals',
  budgetMs: 4.5 * 60 * 1000,
};

const COLUMNS = [
  'forward_id',
  'forward_sent_at',
  'forward_subject',
  'match',
  'candidates',
  'candidate_senders',
  'original_id',
  'original_thread_id',
  'original_message_id',
  'original_date',
  'original_from',
  'original_reply_to',
  'original_subject',
  'original_location',
  'original_attachments',
  'original_body_start',
  'rescued',
];

function recover() {
  if (typeof Gmail === 'undefined') {
    throw new Error('Add the Gmail API service first: Services (+) > Gmail API.');
  }
  clearContinuation_();
  const started = Date.now();
  const sheet = openSheet_();
  console.log('sheet: ' + sheet.getParent().getUrl());
  const done = doneForwardIds_(sheet);
  const label = GmailApp.getUserLabelByName(CONFIG.label) || GmailApp.createLabel(CONFIG.label);

  let left = 0;
  for (const fwd of listForwards_()) {
    if (done.has(fwd.getId())) continue;
    if (Date.now() - started > CONFIG.budgetMs) {
      left++;
      continue;
    }
    sheet.appendRow(rowFor_(fwd, label).map(asText_));
    done.add(fwd.getId());
  }

  if (left > 0) {
    ScriptApp.newTrigger('recover').timeBased().after(60 * 1000).create();
    console.log(left + ' forwards left, continuing in a minute');
  } else {
    console.log('done: ' + done.size + ' rows');
  }
}

// Looks again for the rows recover() found no original for (after a Workspace
// admin restored deleted mail) and rewrites them in place.
function retryMissing() {
  if (typeof Gmail === 'undefined') {
    throw new Error('Add the Gmail API service first: Services (+) > Gmail API.');
  }
  const sheet = openSheet_();
  const label = GmailApp.getUserLabelByName(CONFIG.label) || GmailApp.createLabel(CONFIG.label);
  const last = sheet.getLastRow();
  if (last < 2) return;
  const ids = sheet.getRange(2, 1, last - 1, 1).getValues();
  const matches = sheet.getRange(2, COLUMNS.indexOf('match') + 1, last - 1, 1).getValues();
  let found = 0;
  let missing = 0;
  for (let i = 0; i < ids.length; i++) {
    if (String(matches[i][0]) !== 'none') continue;
    const fwd = GmailApp.getMessageById(String(ids[i][0]));
    const values = rowFor_(fwd, label).map(asText_);
    sheet.getRange(i + 2, 1, 1, values.length).setValues([values]);
    if (values[COLUMNS.indexOf('match')] === 'none') missing++;
    else found++;
  }
  console.log('retry: ' + found + ' found, ' + missing + ' still missing');
}

function listForwards_() {
  const query =
    'in:sent to:' + CONFIG.intercomInbound +
    ' after:' + gmailDay_(CONFIG.sentAfter) +
    ' before:' + gmailDay_(CONFIG.sentBefore);
  const seen = {};
  const out = [];
  for (let start = 0; ; start += 100) {
    const threads = GmailApp.search(query, start, 100);
    if (threads.length === 0) break;
    for (const thread of threads) {
      for (const msg of thread.getMessages()) {
        if (seen[msg.getId()] || !isForward_(msg)) continue;
        seen[msg.getId()] = true;
        out.push(msg);
      }
    }
  }
  out.sort((a, b) => a.getDate() - b.getDate());
  return out;
}

function isForward_(msg) {
  const at = msg.getDate().getTime();
  return (
    addressOf_(msg.getFrom()) === CONFIG.self &&
    msg.getTo().toLowerCase().indexOf(CONFIG.intercomInbound) !== -1 &&
    at >= CONFIG.sentAfter.getTime() &&
    at < CONFIG.sentBefore.getTime()
  );
}

function rowFor_(fwd, label) {
  const subject = fwd.getSubject() || '';
  const found = findOriginal_(fwd, stripFwd_(subject));
  const row = {
    forward_id: fwd.getId(),
    forward_sent_at: fwd.getDate().toISOString(),
    forward_subject: subject,
    match: found.match,
    candidates: found.candidates,
    candidate_senders: found.senders,
  };
  const orig = found.message;
  if (orig) {
    const thread = orig.getThread();
    const location = locationOf_(orig, thread);
    row.original_id = orig.getId();
    row.original_thread_id = thread.getId();
    row.original_message_id = orig.getHeader('Message-ID');
    row.original_date = orig.getDate().toISOString();
    row.original_from = orig.getFrom();
    row.original_reply_to = orig.getReplyTo();
    row.original_subject = orig.getSubject();
    row.original_location = location;
    row.original_attachments = orig.getAttachments({ includeInlineImages: false }).length;
    row.original_body_start = clip_(orig.getPlainBody(), 300);
    row.rescued = rescue_(thread, label, location);
  }
  return COLUMNS.map((c) => (row[c] === undefined || row[c] === null ? '' : row[c]));
}

// Same thread, then a subject search, then a phrase from the body. A candidate is
// any message not sent by support@ before the forward; the body fingerprint
// decides between several.
function findOriginal_(fwd, subject) {
  const fwdPrint = fingerprint_(fwd.getPlainBody());
  const before = fwd.getDate().getTime();
  const usable = (m) =>
    m.getId() !== fwd.getId() &&
    addressOf_(m.getFrom()) !== CONFIG.self &&
    m.getDate().getTime() < before;
  const pick = (messages, how, requireSubject) => {
    const candidates = messages.filter(
      (m) => usable(m) && (!requireSubject || sameSubject_(m.getSubject(), subject))
    );
    const exact = candidates.filter((m) => fwdPrint !== '' && fingerprint_(m.getPlainBody()) === fwdPrint);
    const pool = exact.length > 0 ? exact : requireSubject ? candidates : [];
    if (pool.length === 0) return null;
    pool.sort((a, b) => b.getDate() - a.getDate());
    const senders = {};
    pool.forEach((m) => (senders[addressOf_(m.getReplyTo() || m.getFrom())] = true));
    const senderCount = Object.keys(senders).length;
    let match = exact.length > 0 ? how : how + '-subject-only';
    if (senderCount > 1) match = 'ambiguous';
    return { message: pool[0], match: match, candidates: candidates.length, senders: senderCount };
  };

  const inThread = pick(fwd.getThread().getMessages(), 'thread', true);
  if (inThread) return inThread;

  const until = ' before:' + gmailDay_(new Date(before + 86400000));
  if (subject.trim() !== '') {
    const q = 'in:anywhere -from:' + CONFIG.self + ' subject:"' + searchable_(subject) + '"' + until;
    const bySubject = pick(messagesOf_(GmailApp.search(q, 0, 20)), 'subject', true);
    if (bySubject) return bySubject;
  }

  const phrase = fwdPrint.split(' ').slice(0, 8).join(' ');
  if (phrase.split(' ').length >= 5) {
    const q = 'in:anywhere -from:' + CONFIG.self + ' "' + phrase + '"' + until;
    const byBody = pick(messagesOf_(GmailApp.search(q, 0, 20)), 'body', false);
    if (byBody) return byBody;
  }
  return { message: null, match: 'none', candidates: 0, senders: 0 };
}

function rescue_(thread, label, location) {
  try {
    if (location === 'trash') Gmail.Users.Threads.untrash('me', thread.getId());
    if (location === 'spam') Gmail.Users.Threads.modify({ removeLabelIds: ['SPAM'] }, 'me', thread.getId());
    GmailApp.getThreadById(thread.getId()).addLabel(label);
    return 'yes';
  } catch (e) {
    return 'error: ' + (e && e.message ? e.message : String(e));
  }
}

function locationOf_(msg, thread) {
  if (msg.isInTrash()) return 'trash';
  if (thread.isInSpam()) return 'spam';
  if (msg.isInInbox()) return 'inbox';
  return 'archived';
}

function messagesOf_(threads) {
  const out = [];
  threads.forEach((t) => t.getMessages().forEach((m) => out.push(m)));
  return out;
}

// First 25 words of the text, letters and digits only, links dropped: the HTML and
// plain renderings of one email agree on this even when their markup differs.
function fingerprint_(text) {
  return String(text || '')
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/<[^>]*>/g, ' ')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .split(' ')
    .filter((w) => w !== '')
    .slice(0, 25)
    .join(' ');
}

function sameSubject_(a, b) {
  const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim().toLowerCase();
  return norm(a) === norm(b);
}

function stripFwd_(subject) {
  return String(subject).replace(/^\s*(fwd|fw)\s*:\s*/i, '');
}

function searchable_(subject) {
  return String(subject).replace(/["(){}\[\]]/g, ' ').replace(/\s+/g, ' ').trim();
}

function addressOf_(header) {
  const s = String(header || '');
  const angled = /<\s*([^<>\s]+@[^<>\s]+)\s*>/.exec(s);
  if (angled) return angled[1].toLowerCase();
  const bare = /([^\s<>",;]+@[^\s<>",;]+)/.exec(s);
  return bare ? bare[1].toLowerCase() : '';
}

function clip_(text, max) {
  const s = String(text || '').replace(/\s+/g, ' ').trim();
  return s.length > max ? s.slice(0, max) : s;
}

function gmailDay_(date) {
  return Utilities.formatDate(date, 'UTC', 'yyyy/MM/dd');
}

// Sheets turns text starting with = + - @ into a formula; the apostrophe keeps it text
// and is not part of the value or the CSV.
function asText_(value) {
  const s = String(value);
  return /^[=+\-@]/.test(s) ? "'" + s : s;
}

function openSheet_() {
  const props = PropertiesService.getScriptProperties();
  let ss = null;
  const id = props.getProperty('spreadsheetId');
  if (id) {
    try {
      ss = SpreadsheetApp.openById(id);
    } catch (e) {
      ss = null;
    }
  }
  if (!ss) {
    ss = SpreadsheetApp.create(CONFIG.spreadsheetName);
    props.setProperty('spreadsheetId', ss.getId());
  }
  let sheet = ss.getSheetByName(CONFIG.sheetName);
  if (!sheet) {
    sheet = ss.getSheets()[0].setName(CONFIG.sheetName);
    sheet.getRange(1, 1, sheet.getMaxRows(), COLUMNS.length).setNumberFormat('@');
    sheet.appendRow(COLUMNS);
    sheet.setFrozenRows(1);
  }
  return sheet;
}

function doneForwardIds_(sheet) {
  const done = new Set();
  const last = sheet.getLastRow();
  if (last < 2) return done;
  sheet
    .getRange(2, 1, last - 1, 1)
    .getValues()
    .forEach((r) => r[0] && done.add(String(r[0])));
  return done;
}

function clearContinuation_() {
  ScriptApp.getProjectTriggers()
    .filter((t) => t.getHandlerFunction() === 'recover')
    .forEach((t) => ScriptApp.deleteTrigger(t));
}
