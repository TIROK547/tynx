import wave

from mutagen.flac import VCFLACDict
from mutagen.id3 import SYLT, USLT
from mutagen.mp4 import MP4Tags
from mutagen.wave import WAVE

from metadata import embedded_lyrics, extract, sylt_lrc


def test_wave_id3_lyrics(tmp_path):
    path = tmp_path / "audio"
    with wave.open(str(path), "wb") as stream:
        stream.setparams((1, 2, 8000, 0, "NONE", "NONE"))
        stream.writeframes(bytes(16000 * 6))
    audio = WAVE(path)
    audio.add_tags()
    audio.tags.add(SYLT(encoding=3, lang="fas", format=2, type=1, text=[
        ("سلام ", 250), ("دنیا", 1200), ("\nدوباره", 3000),
    ]))
    audio.tags.add(USLT(encoding=3, lang="fas", text="سلام دنیا"))
    audio.save()
    assert extract(tmp_path)["embedded_lyrics"] == [
        "[00:00.250]<00:00.250>سلام <00:01.200>دنیا\n[00:03.000]<00:03.000>دوباره",
        "سلام دنیا",
    ]


def test_sylt_line_mode_and_invalid_times():
    frame = SYLT(format=2, type=1, text=[("One line", 0), ("Another", 1201)])
    assert sylt_lrc(frame).splitlines() == ["[00:00.000]<00:00.000>One line", "[00:01.201]<00:01.201>Another"]
    frame.format = 1  # MPEG frames are not milliseconds.
    assert not sylt_lrc(frame)
    frame.format = 2
    frame.text.reverse()
    assert not sylt_lrc(frame)


def test_sylt_individual_words_without_separators():
    frame = SYLT(format=2, type=1, text=[("One", 100), ("two", 350), ("three", 2600)])
    assert sylt_lrc(frame).splitlines() == [
        "[00:00.100]<00:00.100>One <00:00.350>two",
        "[00:02.600]<00:02.600>three",
    ]


def test_mp4_and_vorbis_lyrics():
    tags = MP4Tags()
    tags["©lyr"] = ["first line\nnext line"]
    assert list(embedded_lyrics(tags)) == ["first line\nnext line"]
    tags = VCFLACDict()
    tags["SYNCEDLYRICS"] = ["[00:00]one"]
    tags["LYRICS"] = ["one"]
    assert list(embedded_lyrics(tags)) == ["[00:00]one", "one"]
