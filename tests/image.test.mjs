import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  IMAGE_KEY_PATTERN,
  LEGACY_DOTLESS_IMAGE_KEY_PATTERN,
  SUPPORTED_FORMATS,
  buildImageKey,
  detectImageFormat,
} from '../src/image.ts';

const fixture = (name) => readFileSync(new URL('./fixtures/' + name, import.meta.url));

test('does not recognize an empty upload or unrelated binary data as an image', () => {
  assert.equal(detectImageFormat(new Uint8Array()), null);
  assert.equal(detectImageFormat(Uint8Array.of(0x00, 0x42, 0xff, 0x19, 0x7d, 0x33, 0x80, 0x01)), null);
});

for (const [name, format] of [['long-exif.jpg', 'jpeg'], ['long-comment.gif', 'gif']]) {
  test('detects ' + name + ' even when the first frame follows 4 KiB of metadata', () => {
    const bytes = fixture(name);
    assert.equal(detectImageFormat(bytes.subarray(0, 4096)), null);
    assert.equal(detectImageFormat(bytes), format);
  });
}

test('detects a progressive JPEG', () => {
  assert.equal(detectImageFormat(fixture('progressive.jpg')), 'jpeg');
});

test('reads PNG from a nonzero typed-array offset', () => {
  const bytes = Buffer.concat([Buffer.alloc(7), fixture('plain.png')]);
  assert.equal(detectImageFormat(bytes.subarray(7)), 'png');
});

const ns = 'http://www.w3.org/2000/svg';
const detectText = (xml) => detectImageFormat(new TextEncoder().encode(xml));

test('uses the SVG root namespace regardless of declaration order', () => {
  assert.equal(detectText('<s:svg xmlns:s="' + ns + '" xmlns:x="urn:other"/>'), 'svg');
  assert.equal(detectText('<s:svg xmlns:x="urn:other" xmlns:s="' + ns + '"/>'), 'svg');
  assert.equal(detectText('<?xml version="1.0"?><svg xmlns = "' + ns + '"/>'), 'svg');
});

test('requires a well-formed SVG root in the SVG namespace', () => {
  assert.equal(detectText('<root><svg xmlns="' + ns + '"/></root>'), null);
  assert.equal(detectText('<svg xmlns="' + ns + '">'), null);
});

test('rejects SVG roots with a missing or incorrect namespace', () => {
  assert.equal(detectText('<svg><rect/></svg>'), null);
  assert.equal(detectText('<svg xmlns="urn:other"/>'), null);
});

test('detects a deeply nested SVG inside the sniff window', () => {
  const depth = 20000;
  const xml = `<svg xmlns="${ns}">` + '<g>'.repeat(depth) + '</g>'.repeat(depth) + '</svg>';
  assert.equal(detectText(xml), 'svg');
});

test('accepts a DOCTYPE prolog and an unused entity declaration', () => {
  assert.equal(detectText(`<!DOCTYPE svg><svg xmlns="${ns}"/>`), 'svg');
  assert.equal(
    detectText(
      `<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd" ` +
        `[<!ENTITY unused "x">]><svg xmlns="${ns}"/>`,
    ),
    'svg',
  );
});

test('rejects an SVG that uses a custom entity', () => {
  assert.equal(detectText(`<!DOCTYPE svg [<!ENTITY used "x">]><svg xmlns="${ns}">&used;</svg>`), null);
});

test('upload keys have a dot before the extension and are servable', () => {
  for (const format of SUPPORTED_FORMATS) {
    const key = buildImageKey('abcdefghijk', format);
    assert.match(key, IMAGE_KEY_PATTERN, key);
  }
});

test('legacy dotless lookup accepts exactly the keys emitted by the old uploader', () => {
  for (const format of SUPPORTED_FORMATS) {
    const canonical = buildImageKey('abcde123456', format);
    assert.match(canonical.replace('.', ''), LEGACY_DOTLESS_IMAGE_KEY_PATTERN);
    assert.doesNotMatch(canonical, LEGACY_DOTLESS_IMAGE_KEY_PATTERN);
  }
  for (const key of ['abcdefgpng', 'abcde123456jpeg', 'abcde123456exe', 'ABCDE123456png', 'abcde123456/png']) {
    assert.doesNotMatch(key, LEGACY_DOTLESS_IMAGE_KEY_PATTERN);
  }
});
