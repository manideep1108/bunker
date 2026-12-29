"""Bunker's speech server for machines without the MLX engine: dictation and read-aloud, on the processor.

Two routes of the OpenAI API, on a loopback port, behind a key:
  POST /v1/audio/transcriptions   a WAV file in a form          -> {"text", "duration", "language"}
  POST /v1/audio/speech           {"input", "voice", "speed"}   -> a WAV file

Usage: speech.py --port N --listen <parakeet folder> --speak <kokoro folder>   (the key is in BUNKER_SPEECH_KEY)
Models are folders on disk and nothing is ever fetched. Each is loaded at its first use.
"""

from __future__ import annotations

import argparse
import hmac
import io
import json
import os
import re
import subprocess
import threading
import wave
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

os.environ["HF_HUB_OFFLINE"] = "1"

import numpy as np

RATE = 16_000
# Long recordings are read in pieces: the whole of one at once would need memory in step with its length.
PIECE_SECONDS = 120
MOST_BYTES = 2 * 1024**3
LANGUAGES = {"a": "en-us", "b": "en-gb", "e": "es", "f": "fr-fr", "h": "hi", "i": "it", "p": "pt-br"}


def pieces(sound: np.ndarray) -> list[np.ndarray]:
    """Cuts a long recording near every two minutes, each time at the quietest fifth of a second close by."""
    found: list[np.ndarray] = []
    window = RATE // 5
    while len(sound) > PIECE_SECONDS * RATE:
        start = (PIECE_SECONDS - 15) * RATE
        stretch = sound[start : PIECE_SECONDS * RATE]
        loudness = np.square(stretch[: len(stretch) // window * window]).reshape(-1, window).mean(axis=1)
        cut = start + int(loudness.argmin()) * window + window // 2
        found.append(sound[:cut])
        sound = sound[cut:]
    return [*found, sound]


class Speech:
    def __init__(self, listen: str | None, speak: str | None) -> None:
        self.listen_folder, self.speak_folder = listen, speak
        self.listener = self.speaker = None
        self.lock = threading.Lock()

    def transcribe(self, audio: bytes) -> dict:
        if not self.listen_folder:
            raise ValueError("No speech-to-text model was given.")
        # ffmpeg reads every format the app accepts, and gives the one rate the model hears.
        command = ["ffmpeg", "-nostdin", "-v", "error", "-i", "pipe:0", "-vn"]
        command += ["-ac", "1", "-ar", str(RATE), "-f", "f32le", "-"]
        read = subprocess.run(command, input=audio, capture_output=True)
        sound = np.frombuffer(read.stdout, dtype=np.float32)
        if read.returncode != 0 or len(sound) == 0:
            raise ValueError("That file could not be read as audio.")
        with self.lock:
            if self.listener is None:
                import onnx_asr

                self.listener = onnx_asr.load_model(
                    "nemo-parakeet-tdt-0.6b-v3",
                    self.listen_folder,
                    quantization="int8",
                    providers=["CPUExecutionProvider"],
                )
            words = [self.listener.recognize(piece, sample_rate=RATE) for piece in pieces(sound)]
        text = " ".join(word.strip() for word in words if word.strip())
        return {"text": text, "duration": len(sound) / RATE, "language": None}

    def speak(self, text: str, voice: str, speed: float) -> bytes:
        if not self.speak_folder:
            raise ValueError("No text-to-speech model was given.")
        with self.lock:
            if self.speaker is None:
                from kokoro_onnx import Kokoro

                folder = Path(self.speak_folder)
                self.speaker = Kokoro(str(folder / "kokoro-v1.0.onnx"), str(folder / "voices-v1.0.bin"))
            sound, rate = self.speaker.create(text, voice=voice, speed=speed, lang=LANGUAGES.get(voice[:1], "en-us"))
        out = io.BytesIO()
        with wave.open(out, "wb") as file:
            file.setnchannels(1)
            file.setsampwidth(2)
            file.setframerate(rate)
            file.writeframes((np.clip(sound, -1, 1) * 32767).astype("<i2").tobytes())
        return out.getvalue()


def form_file(kind: str, data: bytes) -> bytes:
    """The part of a form named `file`, byte for byte."""
    boundary = re.search(r'boundary="?([^";]+)"?', kind)
    if boundary:
        mark = b"--" + boundary[1].encode("latin-1")
        for part in data.split(mark)[1:]:
            head, found, body = part.partition(b"\r\n\r\n")
            if found and re.search(rb'[; ]name="?file"?(;|\r|$)', head):
                return body.removesuffix(b"\r\n")
    raise ValueError("The form has no file.")


def handler(speech: Speech, key: str) -> type[BaseHTTPRequestHandler]:
    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def reply(self, status: int, data: bytes, kind: str = "application/json") -> None:
            self.send_response(status)
            self.send_header("content-type", kind)
            self.send_header("content-length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def do_GET(self) -> None:
            self.reply(200 if self.path == "/health" else 404, b"{}")

        def do_POST(self) -> None:
            length = int(self.headers.get("content-length") or 0)
            given = self.headers.get("authorization") or ""
            if not hmac.compare_digest(given.encode(), f"Bearer {key}".encode()) or not 0 < length <= MOST_BYTES:
                self.close_connection = True
                return self.reply(401 if length <= MOST_BYTES else 413, b'{"detail": "refused"}')
            data = self.rfile.read(length)
            try:
                if self.path == "/v1/audio/transcriptions":
                    result = speech.transcribe(form_file(self.headers.get("content-type") or "", data))
                    return self.reply(200, json.dumps(result).encode())
                if self.path == "/v1/audio/speech":
                    asked = json.loads(data)
                    sound = speech.speak(str(asked["input"]), str(asked["voice"]), float(asked.get("speed") or 1))
                    return self.reply(200, sound, "audio/wav")
                self.reply(404, b"{}")
            except Exception as error:  # noqa: BLE001 - told to the app, and the server stays up
                self.reply(400, json.dumps({"detail": str(error)}).encode())

        def log_message(self, *_: object) -> None:
            """What is said or spoken is nobody's business, a log's included."""

    return Handler


def main() -> None:
    options = argparse.ArgumentParser()
    options.add_argument("--port", type=int, required=True)
    options.add_argument("--listen")
    options.add_argument("--speak")
    given = options.parse_args()
    speech = Speech(given.listen, given.speak)
    ThreadingHTTPServer(("127.0.0.1", given.port), handler(speech, os.environ["BUNKER_SPEECH_KEY"])).serve_forever()


if __name__ == "__main__":
    main()
