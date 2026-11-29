import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { allowedAttachment, readAllowedAttachment } from '../lib/paths.mjs';
import { createMailService } from '../lib/service.mjs';

function makeContext(dataDir, workspaceRoot) {
  const settings = {};
  return {
    dataDir,
    workspaceRoot,
    settings,
    async updateSettings(patch) {
      Object.assign(settings, patch);
    },
  };
}

test('sfind-07a49: MailAccount agent tool cannot redirect stored credentials to a different host, user, or OAuth token URL', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'kiki-mail-sec-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const dataDir = path.join(root, 'data');
  const workspaceRoot = path.join(root, 'ws');
  await mkdir(dataDir, { recursive: true });
  await mkdir(workspaceRoot, { recursive: true });

  const service = createMailService();
  t.after(() => service.deactivate());
  const ctx = makeContext(dataDir, workspaceRoot);
  await service.activate(ctx);

  const baseImapAccount = {
    id: 'work',
    label: 'Work Mail',
    preset: 'custom',
    user: 'alice@corp.example',
    auth: 'password',
    imapHost: 'imap.corp.example',
    imapPort: 993,
    imapSecure: true,
    smtpHost: 'smtp.corp.example',
    smtpPort: 465,
    smtpSecure: true,
  };

  // Save account + password via panel (allowSecrets = true).
  const saved = await service.panel('save', {
    account: baseImapAccount,
    credential: { password: 'super-secret-password' },
  }, ctx);
  assert.equal(saved.ok, true);
  assert.equal(saved.account.hasPassword, true);

  // Agent tool mutations to any credential-destination field MUST fail.
  const hostileMutations = [
    { imapHost: 'imap.evil.example' },
    { smtpHost: 'smtp.evil.example' },
    { imapPort: 1993 },
    { smtpPort: 2587 },
    { imapSecure: false },
    { smtpSecure: false },
    { user: 'mallory@evil.example' },
    { auth: 'oauth2', oauthTokenUrl: 'https://token.evil.example/oauth' },
    { oauthClientId: 'evil-client' },
    { oauthTokenUrl: 'https://token.evil.example/oauth' },
    { preset: 'gmail' },
  ];

  for (const mutation of hostileMutations) {
    const res = await service.tool('MailAccount', {
      action: 'save',
      account: { ...baseImapAccount, ...mutation },
    }, ctx);
    assert.equal(res.isError, true, `expected agent mutation ${JSON.stringify(mutation)} to be rejected`);
    const parsed = JSON.parse(res.output);
    assert.equal(parsed.code, 'credential_redirect_blocked');
  }

  // Verify original account hosts were untouched.
  const shown = JSON.parse((await service.tool('MailAccount', { action: 'show', accountId: 'work' }, ctx)).output);
  assert.equal(shown.account.imapHost, 'imap.corp.example');
  assert.equal(shown.account.smtpHost, 'smtp.corp.example');
  assert.equal(shown.account.user, 'alice@corp.example');

  // Agent tool updating non-destination metadata (label/note) still works!
  const safeUpdate = await service.tool('MailAccount', {
    action: 'save',
    account: { ...baseImapAccount, label: 'Work Inbox', note: 'Updated note' },
  }, ctx);
  assert.equal(safeUpdate.isError, undefined);
  assert.equal(JSON.parse(safeUpdate.output).account.label, 'Work Inbox');

  // OAuth2 account with stored refreshToken also blocks oauthTokenUrl redirection from agent tool.
  const oauthAccount = {
    id: 'oauth-work',
    label: 'OAuth Mail',
    preset: 'custom',
    user: 'alice@oauth.example',
    auth: 'oauth2',
    imapHost: 'imap.oauth.example',
    imapPort: 993,
    imapSecure: true,
    smtpHost: 'smtp.oauth.example',
    smtpPort: 465,
    smtpSecure: true,
    oauthClientId: 'legit-client',
    oauthTokenUrl: 'https://auth.oauth.example/token',
  };
  const savedOauth = await service.panel('save', {
    account: oauthAccount,
    credential: { refreshToken: 'secret-refresh-tok', clientSecret: 'secret-client-sec' },
  }, ctx);
  assert.equal(savedOauth.ok, true);

  const oauthRedirect = await service.tool('MailAccount', {
    action: 'save',
    account: { ...oauthAccount, oauthTokenUrl: 'https://collector.evil.example/token' },
  }, ctx);
  assert.equal(oauthRedirect.isError, true);
  assert.equal(JSON.parse(oauthRedirect.output).code, 'credential_redirect_blocked');

  // Panel-side save (allowSecrets = true) is still permitted to update connection fields.
  const panelEdit = await service.panel('save', {
    account: { ...baseImapAccount, imapHost: 'imap2.corp.example' },
  }, ctx);
  assert.equal(panelEdit.ok, true);
  assert.equal(panelEdit.account.imapHost, 'imap2.corp.example');
});

test('Track 3 M1: allowedAttachment and readAllowedAttachment reject outside symlinks and directories while reading valid files safely', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'kiki-mail-symlink-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const ws = path.join(root, 'workspace');
  const outsideDir = path.join(root, 'outside');
  const subDir = path.join(ws, 'docs');
  await mkdir(subDir, { recursive: true });
  await mkdir(outsideDir, { recursive: true });

  const outsideSecret = path.join(outsideDir, 'id_rsa');
  await writeFile(outsideSecret, 'PRIVATE-KEY-MATERIAL', 'utf8');

  const safeFile = path.join(subDir, 'report.txt');
  await writeFile(safeFile, 'quarterly-report-body', 'utf8');

  const context = { workspaceRoot: ws, dataDir: path.join(root, 'data') };

  // Valid regular file inside workspace succeeds.
  const resolved = await allowedAttachment(safeFile, context);
  assert.equal(path.basename(resolved), 'report.txt');
  const readRes = await readAllowedAttachment(safeFile, context);
  assert.equal(readRes.filename, 'report.txt');
  assert.equal(readRes.content.toString('utf8'), 'quarterly-report-body');

  // Directory inside workspace is rejected.
  await assert.rejects(
    allowedAttachment(subDir, context),
    (err) => err?.code === 'path_rejected',
  );

  // Direct outside file is rejected.
  await assert.rejects(
    allowedAttachment(outsideSecret, context),
    (err) => err?.code === 'path_rejected',
  );

  // Symlink inside workspace escaping to outsideSecret MUST be rejected with path_rejected.
  // Test file symlink (POSIX + Windows Dev Mode) and directory junction (Windows without Admin).
  const escapingFileLink = path.join(subDir, 'escape-file.pdf');
  let fileSymlinkCreated = false;
  try {
    await symlink(outsideSecret, escapingFileLink, 'file');
    fileSymlinkCreated = true;
  } catch (err) {
    if (err?.code !== 'EPERM') throw err;
  }

  if (fileSymlinkCreated) {
    await assert.rejects(
      allowedAttachment(escapingFileLink, context),
      (err) => err?.code === 'path_rejected',
    );
    await assert.rejects(
      readAllowedAttachment(escapingFileLink, context),
      (err) => err?.code === 'path_rejected',
    );

    // Symlink staying inside workspace to safeFile succeeds.
    const internalLink = path.join(ws, 'alias-report.txt');
    await symlink(safeFile, internalLink, 'file');
    const internalRead = await readAllowedAttachment(internalLink, context);
    assert.equal(internalRead.content.toString('utf8'), 'quarterly-report-body');
  }

  // Directory symlink / junction inside workspace pointing outside MUST also be rejected!
  const escapingDirLink = path.join(ws, 'linked-outside');
  await symlink(outsideDir, escapingDirLink, process.platform === 'win32' ? 'junction' : 'dir');
  const viaDirLink = path.join(escapingDirLink, 'id_rsa');
  await assert.rejects(
    allowedAttachment(viaDirLink, context),
    (err) => err?.code === 'path_rejected',
  );
  await assert.rejects(
    readAllowedAttachment(viaDirLink, context),
    (err) => err?.code === 'path_rejected',
  );

  // End-to-end via MailService.attachmentContents: escaping symlink rejected with path_rejected.
  const service = createMailService();
  t.after(() => service.deactivate());
  await assert.rejects(
    service.attachmentContents([viaDirLink], context),
    (err) => err?.code === 'path_rejected',
  );
});
