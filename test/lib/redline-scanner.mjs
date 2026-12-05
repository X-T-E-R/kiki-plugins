import { execFileSync } from 'node:child_process';
import { hash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { crc32, inflateRawSync } from 'node:zlib';
import tarStream from 'tar-stream';
import yauzl from 'yauzl';

// SHA-256 digests of lowercase blocked public-catalog identifiers (private plugins,
// internal domains, and operator handles) stored without plaintext exposure.
export const DEFAULT_BLOCKED_TOKEN_HASHES = new Set([
  '6cfb41222b43ae6425be793984f030faf5ab69d8c4abb1af7782f248c60fed6c',
  'd9a7099960f3a265f01ce1bfe5781aa2bd80f5e75d0df75ca4dc0fd05be8c073',
  '32817064d33edde915bf079f7ac45509e91283b0a0e492c52c9f9df267658df3',
  '0c58f800eb2d80a21cba83c2a08ae936d8642ead3f75ffcece6a9593af8231bc',
  '0054f6e674de6a02043e5dc832e03257ac2aca0e90aa4331aebf715f6de53383',
  '2b61e4e6824b9ca05ef72bf274e3c692a77ce8184a78b9b946ba6d7e1603188e',
  '70f56525e5e2fab7265a644d3a52cc0ce23c123784a11ad6ea760e127d45a525',
  '9359a0bf0982de21e49dbbc74a7ef5a65137c2c4e0005ee42831bf65d9104353',
]);

export const DEFAULT_LIMITS = Object.freeze({
  maxArchiveDepth: 4,
  maxArchiveEntries: 4096,
  maxEntryBytes: 32 * 1024 * 1024,
  maxTotalBytes: 128 * 1024 * 1024,
  maxConcurrentArchives: 4,
  maxCleanCacheSize: 500_000,
});

export const ZIP_ARCHIVE_EXTENSIONS = new Set([
  '.zip', '.jar', '.whl', '.apk', '.crx', '.vsix', '.nupkg',
]);

export const UNSUPPORTED_ARCHIVE_EXTENSIONS = new Set([
  '.xz', '.7z', '.rar', '.bz2', '.zst', '.cab',
]);

export const RAW_BINARY_EXTENSIONS = new Set([
  '.exe', '.dll', '.so', '.dylib', '.node', '.wasm', '.bin',
  '.o', '.a', '.obj', '.lib', '.pdb', '.class', '.dex', '.pyc', '.pyo', '.rlib',
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.bmp',
  '.woff', '.woff2', '.ttf', '.otf', '.eot',
  '.pdf', '.mp4', '.webm', '.mp3', '.wav',
]);

export const DEFAULT_PLACEHOLDER_USERNAMES = new Set([
  'public', 'default', 'administrator', 'runner', 'runneradmin', 'user', 'users',
  'alice', 'bob', 'carol', 'dave', 'dev', 'developer', 'test', 'tester', 'example',
  'foo', 'bar', 'someone', 'me', 'my', 'name', 'you', 'yourname', 'username',
  'owner', 'admin', 'demo', 'jane', 'john', 'kiki', 'guest', 'shared', 'ci',
  'build', 'builder', 'app', 'fixture', 'private', 'home', 'target', 'local',
  'ubuntu',
]);

// Verified benign public documentation/vendor IP examples (scoped to exact file + literal).
export const DEFAULT_VERIFIED_IP_EXAMPLES = new Map([
  [
    'plugins/official/kiki-mail/vendor/runtime.mjs',
    new Set(['100.64.0.1', '192.168.0.1', '192.168.1.0', '192.168.1.1', '192.168.1.5']),
  ],
  ['plugins/official/kiki-phone/README.md', new Set(['192.168.1.8'])],
  ['plugins/official/kiki-phone/lib/phone-run.mjs', new Set(['192.168.1.5'])],
]);

const TOKEN_RUN_RE = /[A-Za-z0-9][A-Za-z0-9._-]{2,511}/g;
const USER_CHAR = '[\\p{L}\\p{M}\\p{N}._~@+-]';
const WINDOWS_USER_PATH_RE = new RegExp(
  `(?<![A-Za-z0-9_])[A-Za-z]:(?:\\/|\\\\{1,2})[Uu]sers(?:\\/|\\\\{1,2})(?:(${USER_CHAR}+(?: ${USER_CHAR}+){1,2})(?:\\/|\\\\{1,2}|(?=["'\`]))|(${USER_CHAR}{1,64})(?:\\/|\\\\{1,2}|(?=["'\`\\s\\0,;:)\\]}]|$)))`,
  'gu',
);
const MACOS_USER_PATH_RE = new RegExp(
  `(?:(?:file|ssh|sftp):\\/\\/[^/\\s"'\`]*|(?<![A-Za-z0-9._/\\\\-]))\\/Users\\/(${USER_CHAR}{1,64})(?:\\/|(?=["'\`\\s\\0,;:)\\]}]|$))`,
  'gu',
);
const LINUX_HOME_PATH_RE = new RegExp(
  `(?:(?:file|ssh|sftp):\\/\\/[^/\\s"'\`]*|(?<![A-Za-z0-9._/\\\\-]))\\/home\\/(${USER_CHAR}{1,64})(?:\\/|(?=["'\`\\s\\0,;:)\\]}]|$))`,
  'gu',
);

const OCTET_RE = '(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)';
const PRIVATE_LAN_IP_RE = new RegExp(
  `(?<!\\d\\.)(?<!\\d)192\\.168\\.(?!0\\.0(?!\\.?\\d)|255\\.255(?!\\.?\\d))${OCTET_RE}\\.${OCTET_RE}(?!\\.\\d)(?!\\d)`,
  'g',
);
const CGNAT_IP_RE = new RegExp(
  `(?<!\\d\\.)(?<!\\d)100\\.(?!64\\.0\\.0(?!\\.?\\d)|127\\.255\\.255(?!\\.?\\d))(?:6[4-9]|[7-9]\\d|1[01]\\d|12[0-7])\\.${OCTET_RE}\\.${OCTET_RE}(?!\\.\\d)(?!\\d)`,
  'g',
);

const PATH_CHECKS = [
  ['non-placeholder Windows user path', WINDOWS_USER_PATH_RE],
  ['non-placeholder macOS user path', MACOS_USER_PATH_RE],
  ['non-placeholder Linux home path', LINUX_HOME_PATH_RE],
];

const IP_CHECKS = [
  ['non-placeholder private LAN IP', PRIVATE_LAN_IP_RE],
  ['CGNAT/Tailscale IP', CGNAT_IP_RE],
];

export function isIpCheckExempt(relPath) {
  return /(?:^|\/)test\/|\.(?:test|spec)\.[cm]?[jt]s$|_test\.go$/i.test(relPath);
}

function isZipMagic(buf) {
  return buf.length >= 4 && buf[0] === 0x50 && buf[1] === 0x4b
    && ((buf[2] === 0x03 && buf[3] === 0x04) || (buf[2] === 0x05 && buf[3] === 0x06));
}

function isGzipMagic(buf) {
  return buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b;
}

function isTarMagic(buf) {
  if (buf.length < 512) return false;
  return buf.subarray(257, 262).toString('ascii') === 'ustar';
}

function createBudget(limits) {
  return {
    remainingBytes: limits.maxTotalBytes,
    remainingEntries: limits.maxArchiveEntries,
  };
}

function consumeEntries(budget, count, maxArchiveEntries) {
  budget.remainingEntries -= count;
  if (budget.remainingEntries < 0) {
    throw new Error(`Archive entry count exceeds shared limit ${maxArchiveEntries}`);
  }
}

function consumeBytes(budget, bytes, maxTotalBytes) {
  budget.remainingBytes -= bytes;
  if (budget.remainingBytes < 0) {
    throw new Error(`Archive uncompressed bytes exceed shared limit ${maxTotalBytes}`);
  }
}

// Inflate one or more concatenated RFC 1952 gzip members using Node's native zlib,
// charging each member against shared entry/byte budgets and decoding FNAME/FCOMMENT as Latin-1.
export function inflateGzipMembers(buf, limits = DEFAULT_LIMITS, budget = createBudget(limits)) {
  if (buf.length < 18) {
    throw new Error('Truncated gzip stream');
  }
  const members = [];
  const chunks = [];
  let offset = 0;

  while (offset < buf.length) {
    if (offset + 18 > buf.length || buf[offset] !== 0x1f || buf[offset + 1] !== 0x8b || buf[offset + 2] !== 8) {
      throw new Error(`Invalid gzip member header at offset ${offset}`);
    }
    consumeEntries(budget, 1, limits.maxArchiveEntries);

    const flg = buf[offset + 3];
    if (flg & 0xe0) {
      throw new Error(`Unsupported reserved gzip flags 0x${flg.toString(16)} at offset ${offset}`);
    }
    let pos = offset + 10;

    if (flg & 0x04) {
      if (pos + 2 > buf.length) throw new Error('Truncated gzip FEXTRA length');
      const xlen = buf.readUInt16LE(pos);
      pos += 2 + xlen;
      if (pos > buf.length) throw new Error('Truncated gzip FEXTRA payload');
    }

    let fname = '';
    if (flg & 0x08) {
      const end = buf.indexOf(0, pos);
      if (end === -1) throw new Error('Unterminated gzip FNAME header');
      fname = buf.subarray(pos, end).toString('latin1');
      pos = end + 1;
    }

    let fcomment = '';
    if (flg & 0x10) {
      const end = buf.indexOf(0, pos);
      if (end === -1) throw new Error('Unterminated gzip FCOMMENT header');
      fcomment = buf.subarray(pos, end).toString('latin1');
      pos = end + 1;
    }

    if (flg & 0x02) {
      if (pos + 2 > buf.length) throw new Error('Truncated gzip FHCRC');
      pos += 2;
    }

    const maxMemberOut = Math.min(limits.maxEntryBytes, Math.max(0, budget.remainingBytes));
    const inf = inflateRawSync(buf.subarray(pos), {
      info: true,
      maxOutputLength: maxMemberOut,
    });
    const trailerPos = pos + inf.engine.bytesWritten;
    if (trailerPos + 8 > buf.length) {
      throw new Error(`Truncated gzip trailer at offset ${trailerPos}`);
    }
    const expectedCrc = buf.readUInt32LE(trailerPos);
    const expectedSize = buf.readUInt32LE(trailerPos + 4);
    if ((crc32(inf.buffer) >>> 0) !== expectedCrc) {
      throw new Error(`Gzip CRC32 mismatch at offset ${offset}`);
    }
    if ((inf.buffer.length >>> 0) !== expectedSize) {
      throw new Error(`Gzip ISIZE mismatch at offset ${offset}`);
    }

    consumeBytes(budget, inf.buffer.length, limits.maxTotalBytes);
    members.push({ fname, fcomment });
    chunks.push(inf.buffer);
    offset = trailerPos + 8;
  }

  return {
    members,
    inflated: chunks.length === 1 ? chunks[0] : Buffer.concat(chunks),
  };
}

export function extractTarEntries(
  tarBuf,
  limits = DEFAULT_LIMITS,
  budget = createBudget(limits),
  { chargeEntryBytes = true } = {},
) {
  return new Promise((resolve, reject) => {
    if (tarBuf.length < 512 || tarBuf.length % 512 !== 0) {
      reject(new Error(`Invalid or truncated TAR archive size (${tarBuf.length} bytes)`));
      return;
    }
    // Verify the archive ends with at least one 512-byte zero EOF block.
    const tail = tarBuf.subarray(tarBuf.length - 512);
    for (let i = 0; i < 512; i += 1) {
      if (tail[i] !== 0) {
        reject(new Error('Missing TAR end-of-archive zero block'));
        return;
      }
    }

    let settled = false;
    const entries = [];
    const extract = tarStream.extract({ allowUnknownFormat: false });

    const fail = (err) => {
      if (settled) return;
      settled = true;
      extract.destroy();
      reject(err);
    };

    extract.on('error', fail);
    extract.on('finish', () => {
      if (settled) return;
      settled = true;
      resolve(entries);
    });

    extract.on('entry', (header, stream, next) => {
      if (settled) return;
      try {
        // Charge 1 for the entry plus 1 if PAX/GNU extended headers accompanied it.
        const metaRecords = header.pax ? 1 : 0;
        consumeEntries(budget, 1 + metaRecords, limits.maxArchiveEntries);
      } catch (err) {
        stream.resume();
        fail(err);
        return;
      }

      const declaredSize = header.size ?? 0;
      if (declaredSize > limits.maxEntryBytes) {
        stream.resume();
        fail(new Error(`TAR entry ${header.name} exceeds maxEntryBytes (${limits.maxEntryBytes})`));
        return;
      }

      const chunks = [];
      let entryBytes = 0;
      stream.on('error', fail);
      stream.on('data', (chunk) => {
        if (settled) return;
        entryBytes += chunk.length;
        if (entryBytes > limits.maxEntryBytes) {
          stream.destroy();
          fail(new Error(`TAR entry ${header.name} streamed bytes exceeded ${limits.maxEntryBytes}`));
          return;
        }
        if (chargeEntryBytes) {
          try {
            consumeBytes(budget, chunk.length, limits.maxTotalBytes);
          } catch (err) {
            stream.destroy();
            fail(err);
            return;
          }
        }
        chunks.push(chunk);
      });
      stream.on('end', () => {
        if (settled) return;
        const isRegular = !header.type || header.type === 'file' || header.type === 'contiguous-file';
        entries.push({
          name: header.name ?? '',
          linkname: header.linkname ?? '',
          data: isRegular && chunks.length > 0 ? Buffer.concat(chunks) : Buffer.alloc(0),
        });
        next();
      });
    });

    extract.end(tarBuf);
  });
}

export function extractZipEntries(zipBuf, limits = DEFAULT_LIMITS, budget = createBudget(limits)) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let activeZip = null;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      if (activeZip?.isOpen) activeZip.close();
      reject(err);
    };
    const succeed = (entries) => {
      if (settled) return;
      settled = true;
      resolve(entries);
    };

    yauzl.fromBuffer(zipBuf, { lazyEntries: true }, (openErr, zip) => {
      if (openErr) { fail(openErr); return; }
      activeZip = zip;
      const entries = [];

      zip.on('error', fail);
      zip.on('end', () => succeed(entries));
      zip.on('entry', (entry) => {
        if (settled) return;
        try {
          consumeEntries(budget, 1, limits.maxArchiveEntries);
        } catch (err) {
          fail(err);
          return;
        }
        if (entry.fileName.endsWith('/')) {
          entries.push({ name: entry.fileName, linkname: '', data: Buffer.alloc(0) });
          zip.readEntry();
          return;
        }
        if (entry.uncompressedSize > limits.maxEntryBytes) {
          fail(new Error(`ZIP entry ${entry.fileName} exceeds maxEntryBytes (${limits.maxEntryBytes})`));
          return;
        }
        if (entry.uncompressedSize > budget.remainingBytes) {
          fail(new Error(`ZIP archive exceeds shared maxTotalBytes (${limits.maxTotalBytes})`));
          return;
        }

        zip.openReadStream(entry, (streamErr, stream) => {
          if (streamErr) { fail(streamErr); return; }
          const chunks = [];
          let entryBytes = 0;
          stream.on('error', fail);
          stream.on('data', (chunk) => {
            if (settled) return;
            entryBytes += chunk.length;
            if (entryBytes > limits.maxEntryBytes) {
              const err = new Error(`ZIP entry ${entry.fileName} streamed bytes exceeded ${limits.maxEntryBytes}`);
              stream.destroy();
              fail(err);
              return;
            }
            try {
              consumeBytes(budget, chunk.length, limits.maxTotalBytes);
            } catch (err) {
              stream.destroy();
              fail(err);
              return;
            }
            chunks.push(chunk);
          });
          stream.on('end', () => {
            if (settled) return;
            entries.push({ name: entry.fileName, linkname: '', data: Buffer.concat(chunks) });
            zip.readEntry();
          });
        });
      });

      zip.readEntry();
    });
  });
}

function createSemaphore(maxConcurrent) {
  let active = 0;
  const waiters = [];
  return async function withSlot(fn) {
    if (active >= maxConcurrent) {
      await new Promise((resolve) => waiters.push(resolve));
    }
    active += 1;
    try {
      return await fn();
    } finally {
      active -= 1;
      const next = waiters.shift();
      if (next) next();
    }
  };
}

export function createRedlineScanner({
  blockedHashes = DEFAULT_BLOCKED_TOKEN_HASHES,
  placeholderUsernames = DEFAULT_PLACEHOLDER_USERNAMES,
  verifiedIpExamples = DEFAULT_VERIFIED_IP_EXAMPLES,
  limits = DEFAULT_LIMITS,
} = {}) {
  const effectiveLimits = { ...DEFAULT_LIMITS, ...limits };
  const cleanTokens = new Set();
  const withArchiveSlot = createSemaphore(effectiveLimits.maxConcurrentArchives);

  function checkCandidate(candidate) {
    if (cleanTokens.has(candidate)) return null;
    const digest = hash('sha256', candidate);
    if (blockedHashes.has(digest)) return digest;
    if (cleanTokens.size < effectiveLimits.maxCleanCacheSize) cleanTokens.add(candidate);
    return null;
  }

  function checkDotHierarchy(segment) {
    const dotParts = segment.split('.').filter(Boolean);
    const len = dotParts.length;
    if (len === 0) return null;
    for (let i = 0; i < len; i += 1) {
      if (dotParts[i].length >= 3) {
        const hit = checkCandidate(dotParts[i]);
        if (hit) return hit;
      }
      if (i < len - 1) {
        if (len <= 8) {
          for (let end = i + 2; end <= len; end += 1) {
            const sliceHit = checkCandidate(dotParts.slice(i, end).join('.'));
            if (sliceHit) return sliceHit;
          }
        } else {
          const suffixHit = checkCandidate(dotParts.slice(i).join('.'));
          if (suffixHit) return suffixHit;
          const pairHit = checkCandidate(`${dotParts[i]}.${dotParts[i + 1]}`);
          if (pairHit) return pairHit;
        }
      }
    }
    return null;
  }

  function findBlockedHashHit(text) {
    TOKEN_RUN_RE.lastIndex = 0;
    let match;
    while ((match = TOKEN_RUN_RE.exec(text)) !== null) {
      const lower = match[0].toLowerCase();
      let digest = checkCandidate(lower);
      if (digest) return { index: match.index, digestPrefix: digest.slice(0, 12) };

      if (lower.includes('.')) {
        digest = checkDotHierarchy(lower);
        if (digest) return { index: match.index, digestPrefix: digest.slice(0, 12) };
      }

      if (lower.includes('_')) {
        for (const part of lower.split('_')) {
          if (part.length < 3) continue;
          digest = checkCandidate(part);
          if (digest) return { index: match.index, digestPrefix: digest.slice(0, 12) };
          if (part.includes('.')) {
            digest = checkDotHierarchy(part);
            if (digest) return { index: match.index, digestPrefix: digest.slice(0, 12) };
          }
        }
      }

      if (lower.includes('-')) {
        const dashParts = lower.split('-').filter(Boolean);
        const len = dashParts.length;
        for (let i = 0; i < len; i += 1) {
          if (dashParts[i].length >= 3) {
            digest = checkCandidate(dashParts[i]);
            if (digest) return { index: match.index, digestPrefix: digest.slice(0, 12) };
            if (dashParts[i].includes('.')) {
              digest = checkDotHierarchy(dashParts[i]);
              if (digest) return { index: match.index, digestPrefix: digest.slice(0, 12) };
            }
          }
          if (len <= 8) {
            for (let end = i + 2; end <= len; end += 1) {
              if (i === 0 && end === len) continue;
              const span = dashParts.slice(i, end).join('-');
              digest = checkCandidate(span);
              if (digest) return { index: match.index, digestPrefix: digest.slice(0, 12) };
              if (span.includes('.')) {
                digest = checkDotHierarchy(span);
                if (digest) return { index: match.index, digestPrefix: digest.slice(0, 12) };
              }
            }
          } else if (i === 0) {
            for (let end = 2; end < len; end += 1) {
              const prefix = dashParts.slice(0, end).join('-');
              digest = checkCandidate(prefix);
              if (digest) return { index: match.index, digestPrefix: digest.slice(0, 12) };
            }
          } else {
            const tail = dashParts.slice(i).join('-');
            digest = checkCandidate(tail);
            if (digest) return { index: match.index, digestPrefix: digest.slice(0, 12) };
            if (tail.includes('.')) {
              digest = checkDotHierarchy(tail);
              if (digest) return { index: match.index, digestPrefix: digest.slice(0, 12) };
            }
          }
        }
      }
    }
    return null;
  }

  function findStructuralViolations(text, { checkIps = true, allowedIps = null } = {}) {
    const hits = [];
    for (const [label, re] of PATH_CHECKS) {
      re.lastIndex = 0;
      let match;
      while ((match = re.exec(text)) !== null) {
        const username = (match[1] ?? match[2] ?? '').normalize('NFC').toLowerCase();
        if (!placeholderUsernames.has(username)) {
          hits.push(`${label} at offset ${match.index}`);
          break;
        }
      }
    }
    if (checkIps) {
      for (const [label, re] of IP_CHECKS) {
        re.lastIndex = 0;
        let match;
        while ((match = re.exec(text)) !== null) {
          if (allowedIps?.has(match[0])) continue;
          hits.push(`${label} at offset ${match.index}`);
          break;
        }
      }
    }
    return hits;
  }

  function scanTextLines(label, text, { checkIps, allowedIps }) {
    const wholeHashHit = findBlockedHashHit(text);
    const wholeStructural = findStructuralViolations(text, { checkIps, allowedIps });
    if (!wholeHashHit && wholeStructural.length === 0) return [];

    const violations = [];
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      if (wholeHashHit) {
        const hit = findBlockedHashHit(line);
        if (hit) violations.push(`${label}:${i + 1} (blocked digest ${hit.digestPrefix})`);
      }
      if (wholeStructural.length > 0) {
        for (const issue of findStructuralViolations(line, { checkIps, allowedIps })) {
          violations.push(`${label}:${i + 1} (${issue})`);
        }
      }
    }
    if (violations.length === 0) {
      if (wholeHashHit) violations.push(`${label} (blocked digest ${wholeHashHit.digestPrefix})`);
      for (const issue of wholeStructural) violations.push(`${label} (${issue})`);
    }
    return violations;
  }

  function scanBinaryViews(label, buf, { checkIps, allowedIps }) {
    const violations = [];
    const views = [
      ['latin1', buf.toString('latin1')],
      ['utf16le@0', buf.toString('utf16le')],
      ['utf16le@1', buf.length >= 3 ? buf.subarray(1).toString('utf16le') : ''],
    ];
    for (const [encoding, decoded] of views) {
      if (!decoded) continue;
      const hit = findBlockedHashHit(decoded);
      if (hit) violations.push(`${label}@${encoding}:${hit.index} (blocked digest ${hit.digestPrefix})`);
      for (const issue of findStructuralViolations(decoded, { checkIps, allowedIps })) {
        violations.push(`${label}@${encoding} (${issue})`);
      }
    }
    return violations;
  }

  function scanMetadataField(label, fieldName, value, { checkIps, allowedIps }) {
    if (!value) return [];
    const violations = [];
    const hit = findBlockedHashHit(value);
    if (hit) violations.push(`${label} (${fieldName} matched blocked digest ${hit.digestPrefix})`);
    for (const issue of findStructuralViolations(value, { checkIps, allowedIps })) {
      violations.push(`${label} (${fieldName}: ${issue})`);
    }
    return violations;
  }

  function resolveAllowedIpsForArchiveMember(virtualPath, entryName, inheritedAllowedIps, depth) {
    if (inheritedAllowedIps) return inheritedAllowedIps;
    if (depth !== 0) return null;
    const match = /^(?:dist\/assets|plugins\/cdn\/official\/[^/]+)\/([a-z0-9-]+)-\d+\.\d+\.\d+(?:-[0-9a-z.-]+)?\.zip$/i.exec(virtualPath);
    if (!match) return null;
    const pluginId = match[1];
    const normalizedEntry = entryName.replace(/\\/g, '/').replace(/^\.\//, '');
    if (!normalizedEntry.startsWith(`${pluginId}/`)) return null;
    return verifiedIpExamples.get(`plugins/official/${normalizedEntry}`) ?? null;
  }

  async function scanArchiveEntries(virtualPath, entries, { checkIps, allowedIps, depth, budget }) {
    const violations = [];
    for (const entry of entries) {
      const memberLabel = `${virtualPath}!/${entry.name}`;
      violations.push(...scanMetadataField(memberLabel, 'member path', entry.name, { checkIps, allowedIps }));
      violations.push(...scanMetadataField(memberLabel, 'symlink target', entry.linkname, { checkIps, allowedIps }));
      if (entry.data.length > 0) {
        const memberAllowedIps = resolveAllowedIpsForArchiveMember(virtualPath, entry.name, allowedIps, depth);
        const inner = await scanBuffer(memberLabel, entry.data, {
          checkIps,
          allowedIps: memberAllowedIps,
          depth: depth + 1,
          budget,
        });
        violations.push(...inner);
      }
    }
    return violations;
  }

  async function expandArchive(virtualPath, buf, { isZip, isTgz, isTar, lowerPath, checkIps, allowedIps, depth, budget }) {
    if (isZip) {
      const entries = await extractZipEntries(buf, effectiveLimits, budget);
      return await scanArchiveEntries(virtualPath, entries, { checkIps, allowedIps, depth, budget });
    }
    if (isTar && !isTgz) {
      const entries = await extractTarEntries(buf, effectiveLimits, budget, { chargeEntryBytes: true });
      return await scanArchiveEntries(virtualPath, entries, { checkIps, allowedIps, depth, budget });
    }
    const { members, inflated } = inflateGzipMembers(buf, effectiveLimits, budget);
    const violations = [];
    for (const m of members) {
      violations.push(...scanMetadataField(virtualPath, 'gzip FNAME', m.fname, { checkIps, allowedIps }));
      violations.push(...scanMetadataField(virtualPath, 'gzip FCOMMENT', m.fcomment, { checkIps, allowedIps }));
    }
    if (isTgz || isTarMagic(inflated)) {
      const entries = await extractTarEntries(inflated, effectiveLimits, budget, { chargeEntryBytes: false });
      violations.push(...await scanArchiveEntries(virtualPath, entries, { checkIps, allowedIps, depth, budget }));
      return violations;
    }
    const firstFname = members.find((m) => m.fname)?.fname ?? '';
    const innerPath = firstFname
      ? `${virtualPath}!/${firstFname}`
      : (lowerPath.endsWith('.gz') ? virtualPath.slice(0, -3) : `${virtualPath}!/gunzip`);
    violations.push(...await scanBuffer(innerPath, inflated, {
      checkIps,
      allowedIps,
      depth: depth + 1,
      budget,
    }));
    return violations;
  }

  async function scanBuffer(virtualPath, buf, { checkIps = true, allowedIps = null, depth = 0, budget = null } = {}) {
    const lowerPath = virtualPath.toLowerCase();
    const ext = path.extname(lowerPath);
    if (UNSUPPORTED_ARCHIVE_EXTENSIONS.has(ext)) {
      return [`${virtualPath} (unsupported compressed archive extension ${ext}; cannot inspect members)`];
    }

    const isTgz = lowerPath.endsWith('.tar.gz') || ext === '.tgz';
    const isZip = ZIP_ARCHIVE_EXTENSIONS.has(ext) || isZipMagic(buf);
    const isGz = !isTgz && (ext === '.gz' || isGzipMagic(buf));
    const isTar = !isTgz && !isZip && !isGz && (ext === '.tar' || isTarMagic(buf));

    if (isZip || isTgz || isTar || isGz) {
      if (depth >= effectiveLimits.maxArchiveDepth) {
        return [`${virtualPath} (archive nesting depth exceeded limit ${effectiveLimits.maxArchiveDepth})`];
      }
      const activeBudget = budget ?? createBudget(effectiveLimits);
      const run = () => expandArchive(virtualPath, buf, {
        isZip,
        isTgz,
        isTar,
        lowerPath,
        checkIps,
        allowedIps,
        depth,
        budget: activeBudget,
      });
      try {
        return depth === 0 ? await withArchiveSlot(run) : await run();
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        return [`${virtualPath} (archive unpack failed: ${reason})`];
      }
    }

    if (RAW_BINARY_EXTENSIONS.has(ext) || buf.includes(0)) {
      return scanBinaryViews(virtualPath, buf, { checkIps, allowedIps });
    }
    return scanTextLines(virtualPath, buf.toString('utf8'), { checkIps, allowedIps });
  }

  async function scanRepoFiles(repoRoot, relPaths, { concurrency = 32 } = {}) {
    const violations = [];
    let cursor = 0;
    const workerCount = Math.min(concurrency, Math.max(1, relPaths.length));

    await Promise.all(Array.from({ length: workerCount }, async () => {
      while (cursor < relPaths.length) {
        const rel = relPaths[cursor];
        cursor += 1;
        const full = path.join(repoRoot, rel);
        const checkIps = !isIpCheckExempt(rel);
        const allowedIps = verifiedIpExamples.get(rel) ?? null;
        violations.push(...scanMetadataField(rel, 'path', rel, { checkIps, allowedIps }));

        let buf;
        try {
          buf = await readFile(full);
        } catch (err) {
          if (err && typeof err === 'object' && err.code === 'ENOENT') continue;
          throw err;
        }
        const fileViolations = await scanBuffer(rel, buf, { checkIps, allowedIps, depth: 0 });
        if (fileViolations.length > 0) violations.push(...fileViolations);
      }
    }));

    return violations.sort();
  }

  return {
    findBlockedHashHit,
    findStructuralViolations,
    scanBuffer,
    scanRepoFiles,
  };
}

async function walkOptionalDir(repoRoot, relDir) {
  const root = path.join(repoRoot, relDir);
  if (!existsSync(root)) return [];
  const out = [];
  async function walk(dir) {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name === '.git' || entry.name === 'node_modules' || entry.name === '.tmp') continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else if (entry.isFile()) {
        out.push(path.relative(repoRoot, full).split(path.sep).join('/'));
      }
    }
  }
  await walk(root);
  return out;
}

export async function listRepoScanTargets(repoRoot, { releaseDirs = ['dist', 'plugins/cdn'] } = {}) {
  const trackedRaw = execFileSync('git', ['ls-files', '-z'], {
    cwd: repoRoot,
    maxBuffer: 64 * 1024 * 1024,
  });
  const seen = new Set();
  for (const rel of trackedRaw.toString('utf8').split('\0')) {
    if (!rel) continue;
    if (existsSync(path.join(repoRoot, rel))) seen.add(rel);
  }
  for (const dir of releaseDirs) {
    for (const rel of await walkOptionalDir(repoRoot, dir)) {
      seen.add(rel);
    }
  }
  return [...seen].sort();
}
