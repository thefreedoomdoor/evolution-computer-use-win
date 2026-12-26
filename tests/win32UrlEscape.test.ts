// tests/win32UrlEscape.test.ts
// #19: URL opened through the helper must stay one browser argument. Whitespace or control characters are refused,
// and the remaining URL is quoted/escaped for the Windows command line on both browser branches and the fallback.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const WIN32_PATH = fileURLToPath(new URL('../src/desktop/win32.ps1', import.meta.url));
const SOURCE = readFileSync(WIN32_PATH, 'utf8');
const WINDOWS_ONLY = process.platform === 'win32' ? false : 'Windows only';
const POWERSHELL_ARGS = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass'];

function extractFunction(name: string): string {
  const pattern = new RegExp('function ' + name + '\\([^\\r\\n]*\\) \\{[\\s\\S]*?\\r?\\n\\}');
  const match = pattern.exec(SOURCE);
  assert.ok(match, 'missing function ' + name + ' in win32.ps1');
  return match[0];
}

interface UrlCaseResult { ok: boolean; value: string; error: string; }

function runSafeUrl(urls: string[]): UrlCaseResult[] {
  const fn = extractFunction('ConvertTo-SafeUrlArgument');
  const payload = Buffer.from(JSON.stringify(urls), 'utf8').toString('base64');
  const script = [
    "$ErrorActionPreference = 'Stop'",
    '[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false',
    fn,
    "$urls = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('" + payload + "')) | ConvertFrom-Json",
    '$results = @()',
    'foreach ($u in @($urls)) {',
    "  try { $results += @{ ok = $true; value = (ConvertTo-SafeUrlArgument $u); error = '' } }",
    "  catch { $results += @{ ok = $false; value = ''; error = $_.Exception.Message } }",
    '}',
    'ConvertTo-Json -InputObject @($results) -Compress',
  ].join('\n');
  const result = spawnSync('powershell.exe', [...POWERSHELL_ARGS, '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], {
    timeout: 60000, encoding: 'utf8',
  });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, 'powershell failed: ' + result.stderr + '\n' + result.stdout);
  const parsed = JSON.parse(result.stdout.trim());
  const list = Array.isArray(parsed) ? parsed : [parsed];
  assert.equal(list.length, urls.length, 'one result per URL');
  return list as UrlCaseResult[];
}

test('safe URL argument accepts http(s), quotes the URL and escapes quotes and trailing backslashes', { skip: WINDOWS_ONLY }, () => {
  const urls = [
    'https://example.com/path?a=1&b=2#frag',
    'http://example.com',
    'HTTPS://EXAMPLE.COM/A',
    'https://example.com/a"b',
    'https://example.com/a\\',
    'https://example.com/a\\"b',
    'https://example.com/路径?q=中文',
  ];
  const results = runSafeUrl(urls);
  assert.deepEqual(results.map(r => r.ok), urls.map(() => true));
  assert.deepEqual(results.map(r => r.value), [
    '"https://example.com/path?a=1&b=2#frag"',
    '"http://example.com"',
    '"HTTPS://EXAMPLE.COM/A"',
    '"https://example.com/a\\"b"',
    '"https://example.com/a\\\\"',
    '"https://example.com/a\\\\\\"b"',
    '"https://example.com/路径?q=中文"',
  ]);
  assert.deepEqual(results.map(r => r.error), urls.map(() => ''));
});

test('safe URL argument rejects empty, non-http(s), whitespace and control characters', { skip: WINDOWS_ONLY }, () => {
  const urlError = 'url must start with http:// or https://';
  const charError = 'url cannot contain whitespace or control characters';
  const cases: Array<[string, string]> = [
    ['', 'url required'],
    ['   ', urlError],
    ['javascript:alert(1)', urlError],
    ['file:///C:/Windows/System32/calc.exe', urlError],
    ['ftp://example.com', urlError],
    ['https://example.com/a b', charError],
    ['https://example.com/a --disable-web-security', charError],
    ['https://example.com/a\tb', charError],
    ['https://example.com/a\nb', charError],
    ['https://example.com/a\rb', charError],
    ['https://example.com/a\u0000b', charError],
    ['https://example.com/a\u009fb', charError],
    ['https://example.com/a\u00a0b', charError],
    ['https://example.com/a\u2028b', charError],
  ];
  const results = runSafeUrl(cases.map(c => c[0]));
  assert.deepEqual(results.map(r => r.ok), cases.map(() => false));
  assert.deepEqual(results.map(r => r.value), cases.map(() => ''));
  assert.deepEqual(results.map(r => r.error), cases.map(c => c[1]));
});

test('both isolated browser branches pass the quoted URL argument, never the raw URL', () => {
  const fn = extractFunction('Open-IsolatedSessionUrl');
  assert.match(fn, /\$urlArg = ConvertTo-SafeUrlArgument \$Url\r?\n/);
  assert.ok(fn.indexOf('$urlArg = ConvertTo-SafeUrlArgument $Url') < fn.indexOf('try {'), 'validates before the try that swallows failures');
  assert.match(fn, /ArgumentList = @\('-profile', \$quotedProfile, '-no-remote', \$urlArg\)/);
  assert.match(fn, /'--new-window', \$urlArg\)/);
  for (const line of fn.split(/\r?\n/).filter(l => l.includes('ArgumentList'))) {
    assert.equal(line.includes('$Url'), false, 'raw $Url on ArgumentList line: ' + line);
  }
});

test('the helper url action validates before both the isolated launch and the ShellExecute fallback', () => {
  const fn = extractFunction('Run');
  const block = /    'url' \{[\s\S]*?\r?\n    \}/.exec(fn);
  assert.ok(block, 'missing url branch in Run');
  const body = block[0];
  assert.match(body, /\$url = \[string\]\$a\.url/);
  assert.match(body, /\$null = ConvertTo-SafeUrlArgument \$url/);
  assert.match(body, /\$launched = Open-IsolatedSessionUrl \$url/);
  assert.match(body, /Start-Process -FilePath \$url; return @\{\}/);
  assert.ok(body.indexOf('ConvertTo-SafeUrlArgument $url') < body.indexOf('if ($a.isolated)'), 'validation precedes the isolated branch');
  assert.ok(body.indexOf('ConvertTo-SafeUrlArgument $url') < body.indexOf('Start-Process -FilePath $url'), 'validation precedes the fallback');
});

test('win32.ps1 parses under Windows PowerShell with zero errors', { skip: WINDOWS_ONLY }, () => {
  const pathArg = WIN32_PATH.replace(/'/g, "''");
  const command = [
    "$ErrorActionPreference = 'Stop'",
    '$tokens = $null; $errors = $null',
    "[System.Management.Automation.Language.Parser]::ParseFile('" + pathArg + "', [ref]$tokens, [ref]$errors) | Out-Null",
    "Write-Output ('ERRORS=' + $errors.Count)",
    "foreach ($e in $errors) { Write-Output ('ERROR=' + $e.Message) }",
  ].join('; ');
  const result = spawnSync('powershell.exe', [...POWERSHELL_ARGS, '-Command', command], { timeout: 60000, encoding: 'utf8' });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^ERRORS=0$/m, result.stdout);
});
