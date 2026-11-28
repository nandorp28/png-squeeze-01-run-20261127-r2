/* sqz.c — raw bytes in, zlib stream(s) out, via libdeflate.
 *
 * Usage: sqz <level>          single mode: read all of stdin, write the
 *                             zlib stream for it to stdout.
 *        sqz <level> batch    framed mode: stdin is a sequence of frames
 *                             [uint32le length][bytes]; stdout is one
 *                             frame per input frame, in order, each
 *                             holding that frame's zlib stream.
 * Exit status 0 on success, 1 on any failure (the caller falls back to
 * another deflater).  Deterministic: output depends only on the input
 * bytes and the level.
 */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "libdeflate.h"

static unsigned char *read_all(FILE *f, size_t *out_len)
{
	size_t cap = 1u << 20, len = 0;
	unsigned char *buf = malloc(cap);
	if (!buf)
		return NULL;
	for (;;) {
		if (len == cap) {
			cap *= 2;
			unsigned char *nb = realloc(buf, cap);
			if (!nb) {
				free(buf);
				return NULL;
			}
			buf = nb;
		}
		size_t r = fread(buf + len, 1, cap - len, f);
		if (r == 0)
			break;
		len += r;
	}
	*out_len = len;
	return buf;
}

static int emit_zlib(struct libdeflate_compressor *c, const unsigned char *in,
		     size_t len, FILE *out)
{
	size_t bound = libdeflate_zlib_compress_bound(c, len);
	unsigned char *obuf = malloc(bound ? bound : 1);
	if (!obuf)
		return 0;
	size_t n = libdeflate_zlib_compress(c, in, len, obuf, bound);
	int ok = n != 0 && fwrite(obuf, 1, n, out) == n;
	free(obuf);
	return ok;
}

static void put_u32le(unsigned char *p, unsigned long v)
{
	p[0] = (unsigned char)v;
	p[1] = (unsigned char)(v >> 8);
	p[2] = (unsigned char)(v >> 16);
	p[3] = (unsigned char)(v >> 24);
}

static unsigned long get_u32le(const unsigned char *p)
{
	return (unsigned long)p[0] | ((unsigned long)p[1] << 8) |
	       ((unsigned long)p[2] << 16) | ((unsigned long)p[3] << 24);
}

int main(int argc, char **argv)
{
	if (argc < 2)
		return 1;
	int level = atoi(argv[1]);
	if (level < 1 || level > 12)
		return 1;
	int batch = argc > 2 && strcmp(argv[2], "batch") == 0;

	size_t in_len = 0;
	unsigned char *in = read_all(stdin, &in_len);
	if (!in)
		return 1;

	struct libdeflate_compressor *c = libdeflate_alloc_compressor(level);
	if (!c) {
		free(in);
		return 1;
	}

	int ok = 1;
	if (!batch) {
		ok = emit_zlib(c, in, in_len, stdout);
	} else {
		/* Compress into a scratch buffer first so each frame can be
		 * length-prefixed, then stream the frames out. */
		size_t pos = 0;
		while (ok && pos < in_len) {
			if (in_len - pos < 4) {
				ok = 0;
				break;
			}
			unsigned long flen = get_u32le(in + pos);
			pos += 4;
			if (flen > in_len - pos) {
				ok = 0;
				break;
			}
			size_t bound = libdeflate_zlib_compress_bound(c, flen);
			unsigned char *obuf = malloc(bound ? bound : 1);
			if (!obuf) {
				ok = 0;
				break;
			}
			size_t n = libdeflate_zlib_compress(c, in + pos, flen,
							    obuf, bound);
			if (n == 0) {
				free(obuf);
				ok = 0;
				break;
			}
			unsigned char hdr[4];
			put_u32le(hdr, (unsigned long)n);
			if (fwrite(hdr, 1, 4, stdout) != 4 ||
			    fwrite(obuf, 1, n, stdout) != n)
				ok = 0;
			free(obuf);
			pos += flen;
		}
	}

	libdeflate_free_compressor(c);
	free(in);
	return ok ? 0 : 1;
}

