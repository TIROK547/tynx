"""One JSON line per local audio file. Only Mutagen format decoding lives here."""
import json
import re
import sys
from datetime import UTC, datetime
from pathlib import Path

from mutagen import File, MutagenError
from mutagen.mp4 import MP4Tags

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


def sylt_lrc(frame):
    """Convert millisecond ID3 syllables to enhanced LRC for the shared parser."""
    if frame.format != 2 or frame.type not in (0, 1) or len(frame.text) > 20000:
        return ""
    # Some writers omit newlines. Keep whole phrases as lines, but group
    # individually stamped words at pauses without changing their times.
    breaks = any("\n" in s or "\r" in s for s, _ in frame.text)
    spaces = any(s != s.strip() for s, _ in frame.text)
    phrases = not (breaks or spaces) and any(" " in s for s, _ in frame.text)
    lines = []
    new_line = True
    count = 0
    previous = -1
    for text, ms in frame.text:
        if ms < previous or ms >= 60_000_000:
            return ""
        if not breaks and (phrases or ms - previous >= 1500 or count >= 8):
            new_line = True
        previous = ms
        stamp = f"{ms // 60000:02d}:{ms // 1000 % 60:02d}.{ms % 1000:03d}"
        for i, part in enumerate(text.replace("\r", "\n").split("\n")):
            if i:
                new_line = True
            if not part:
                continue
            if new_line:
                lines.append(f"\n[{stamp}]")
                new_line = False
                count = 0
            elif not spaces:
                lines.append(" ")
            lines.append(f"<{stamp}>{part}")
            count += 1
    return "".join(lines).strip()


def embedded_lyrics(tags):
    if not tags:
        return
    if hasattr(tags, "getall"):
        for frame in tags.getall("SYLT"):
            yield sylt_lrc(frame)
        for frame in tags.getall("USLT"):
            yield frame.text
        for frame in tags.getall("TXXX"):
            if frame.desc.upper() in ("LYRICS", "SYNCEDLYRICS", "UNSYNCEDLYRICS"):
                yield from frame.text
    elif isinstance(tags, MP4Tags):
        yield from tags.get("©lyr", [])
    else:
        for key in ("syncedlyrics", "lyrics", "unsyncedlyrics"):
            values = tags.get(key, [])
            if isinstance(values, list):
                yield from values


def extract(directory):
    path = directory / "audio"
    audio = File(path)
    tags = File(path, easy=True)
    genre, year = genre_year(tags)
    result = {"genre": genre, "release_year": year, "duration": duration_of(audio)}
    if audio is not None:
        candidates = []
        remaining = 512 * 1024
        for text in embedded_lyrics(audio.tags):
            if isinstance(text, str) and 0 < len(text) <= remaining and text.strip():
                candidates.append(text.strip("\ufeff\0 \r\n"))
                remaining -= len(text)
                if len(candidates) == 8:
                    break
        if candidates:
            result["embedded_lyrics"] = candidates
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
