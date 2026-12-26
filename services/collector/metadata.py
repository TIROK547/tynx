"""One JSON line per local audio file. Only Mutagen format decoding lives here."""
import json
import re
import sys
from datetime import UTC, datetime
from pathlib import Path

from mutagen import File, MutagenError

from cover_art import embedded_images
from media_duration import duration_of


def music_tags(source, **options) -> tuple[str, int | None]:
    """Read embedded tags. The Telegram message date is unrelated to the release."""
    try:
        audio = File(source, easy=True, **options)
        return genre_year(audio)
    except (MutagenError, ValueError, EOFError):
        return "", None


def genre_year(audio):
    tags = audio.tags if audio is not None and audio.tags else {}
    genre = "; ".join(str(value).strip() for value in tags.get("genre", []))[:160]
    for field in ("originaldate", "releasedate", "date", "year"):
        for value in tags.get(field, []):
            match = re.match(r"^(19\d{2}|20\d{2})(?:$|[-/ .])", str(value).strip())
            if match and int(match[1]) <= datetime.now(UTC).year:
                return genre, int(match[1])
    return genre, None


def extract(directory):
    path = directory / "audio"
    audio = File(path)
    tags = File(path, easy=True)
    genre, year = genre_year(tags)
    result = {"genre": genre, "release_year": year, "duration": duration_of(audio)}
    # WAV and AIFF can expose raw ID3 frames even with easy=True.
    for name, frame in (("artist", "TPE1"), ("title", "TIT2")):
        values = tags.get(name) if tags else None
        if not values and audio and audio.tags:
            values = getattr(audio.tags.get(frame), "text", None)
        if values:
            result[name] = str(values[0])
    total = 0
    for i, (front, data) in enumerate(embedded_images(audio)):
        if i >= 16:
            break
        if not data or total + len(data) > 32 << 20:
            continue
        total += len(data)
        (directory / f"picture-{int(front)}-{i}").write_bytes(data)
    return result


if __name__ == "__main__":
    for line in sys.stdin:
        try:
            print(json.dumps(extract(Path(json.loads(line))), allow_nan=False), flush=True)
        except OSError:
            print('{"error":true}', flush=True)
        except Exception as error:
            # Malformed optional tags must not block playback of the underlying audio.
            print(type(error).__name__, file=sys.stderr)
            print("{}", flush=True)
