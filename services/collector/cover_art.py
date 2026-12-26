from base64 import b64decode
from mutagen import MutagenError
from mutagen.flac import Picture
from mutagen.id3 import PictureType


def embedded_images(audio):
    tags = getattr(audio, "tags", None)
    if getattr(audio, "pictures", None):
        for picture in audio.pictures:
            yield picture.type == PictureType.COVER_FRONT, picture.data
    elif hasattr(tags, "getall"):
        for picture in tags.getall("APIC"):
            yield picture.type == PictureType.COVER_FRONT, picture.data
    elif tags:
        for picture in tags.get("covr", []):
            yield True, picture
        for encoded in tags.get("metadata_block_picture", []):
            try:
                picture = Picture(b64decode(encoded))
            except (MutagenError, ValueError):
                continue
            yield picture.type == PictureType.COVER_FRONT, picture.data
