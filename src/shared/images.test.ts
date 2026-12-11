import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MAX_EDGE, MAX_IMAGE_BYTES, bytesOf, fileExt, fitWithin, sendsAsIs, sizeText, sniffImage } from './images.ts';

test('an image is known by its first bytes, not its name', () => {
	assert.equal(sniffImage(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a])), 'image/png');
	assert.equal(sniffImage(new Uint8Array([0xff, 0xd8, 0xff, 0xe0])), 'image/jpeg');
	assert.equal(sniffImage(new TextEncoder().encode('GIF89a')), 'image/gif');
	assert.equal(sniffImage(new TextEncoder().encode('RIFF\0\0\0\0WEBPVP8 ')), 'image/webp');
	assert.equal(sniffImage(new TextEncoder().encode('RIFF\0\0\0\0WAVEfmt ')), null, 'a sound file is a RIFF too');
	assert.equal(sniffImage(new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg">')), null);
	assert.equal(sniffImage(new Uint8Array([])), null);
});

test('a large image is brought down by its longer side and keeps its shape', () => {
	assert.deepEqual(fitWithin(3024, 1964), { width: 2000, height: 1299 });
	assert.deepEqual(fitWithin(1000, 4000), { width: 500, height: 2000 });
	assert.deepEqual(fitWithin(800, 600), { width: 800, height: 600 }, 'never made larger');
	assert.deepEqual(fitWithin(MAX_EDGE, MAX_EDGE), { width: MAX_EDGE, height: MAX_EDGE });
	assert.deepEqual(fitWithin(30000, 2), { width: 2000, height: 1 }, 'a sliver keeps a pixel');
});

test('what goes as it is', () => {
	assert.equal(sendsAsIs('image/png', 200_000, 1440, 900), true);
	assert.equal(sendsAsIs('image/png', 200_000, 3024, 1964), false, 'too many pixels');
	assert.equal(sendsAsIs('image/jpeg', MAX_IMAGE_BYTES + 1, 800, 600), false, 'too many bytes');
	assert.equal(sendsAsIs('image/tiff', 1000, 10, 10), false, 'a kind Claude does not read');
	assert.equal(sendsAsIs(null, 1000, 10, 10), false);
});

test('a file is kept under its own extension when that is a plain one', () => {
	assert.equal(fileExt('Quarterly report.PDF'), 'pdf');
	assert.equal(fileExt('archive.tar.gz'), 'gz');
	assert.equal(fileExt('Makefile'), '');
	assert.equal(fileExt('.env'), '', 'a dot file has a name, not an extension');
	assert.equal(fileExt('notes.'), '');
	assert.equal(fileExt('odd.na me'), '');
	assert.equal(fileExt('x.../../etc'), '');
	assert.equal(fileExt(`long.${'a'.repeat(17)}`), '');
});

test('a size is said in the unit a person would use', () => {
	assert.equal(sizeText(0), '0 bytes');
	assert.equal(sizeText(1), '1 byte');
	assert.equal(sizeText(812), '812 bytes');
	assert.equal(sizeText(1000), '1 KB');
	assert.equal(sizeText(14_400), '14 KB');
	assert.equal(sizeText(999_499), '999 KB');
	assert.equal(sizeText(999_500), '1.0 MB');
	assert.equal(sizeText(2_340_000), '2.3 MB');
});

test('base64 becomes the bytes it stands for', () => {
	assert.deepEqual([...bytesOf('')], []);
	assert.deepEqual([...bytesOf(btoa('a,b\n1,2\n'))], [...new TextEncoder().encode('a,b\n1,2\n')]);
	assert.deepEqual([...bytesOf('iVBORw0KGgr/AID+')], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0x00, 0x80, 0xfe]);
});
