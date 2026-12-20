"""Decode one bounded raster from stdin, return only freshly encoded WebP."""
import io
import resource
import sys

resource.setrlimit(resource.RLIMIT_CPU, (6, 7))
resource.setrlimit(resource.RLIMIT_AS, (142 * 1024**2,) * 2)
from PIL import Image, ImageOps

Image.MAX_IMAGE_PIXELS = 8_000_000
raw = sys.stdin.buffer.read(3 * 1024**2 + 1)
if not raw or len(raw) > 3 * 1024**2:
    raise SystemExit(1)
fmt = {'jpeg': 'JPEG', 'png': 'PNG', 'webp': 'WEBP'}[sys.argv[1]]
with Image.open(io.BytesIO(raw), formats=[fmt]) as src:
    if (src.width * src.height > Image.MAX_IMAGE_PIXELS or max(src.size) > 12000
            or getattr(src, 'is_animated', False)):
        raise SystemExit(1)
    src.thumbnail((1920, 1920), Image.Resampling.LANCZOS)
    ImageOps.exif_transpose(src, in_place=True)
    mode = 'RGBA' if 'A' in src.getbands() or 'transparency' in src.info else 'RGB'
    image = src.convert(mode)
    image.info.clear()
    image.save(sys.stdout.buffer, format='WEBP', quality=84, method=4)
