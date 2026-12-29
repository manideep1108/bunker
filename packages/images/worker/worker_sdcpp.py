"""Bunker's image worker for NVIDIA cards: the same commands and events as `worker.py`, run by stable-diffusion.cpp.

`worker.py` keeps an mflux model in its own memory. This one starts `sd-server` on a loopback port, which keeps the
model on the card, and turns each command into one of its jobs. A model folder holds one weight file per part:

  transformer/*.gguf|safetensors   text_encoder/*.gguf|safetensors   vae/*.safetensors

`sd-server` never downloads anything here: it is only given files that exist. It is stopped with the worker.
"""

from __future__ import annotations

import base64
import http.client
import json
import os
import queue
import shutil
import signal
import socket
import subprocess
import sys
import threading
import time
import traceback
from pathlib import Path

import worker as shared
from worker import WIRED, Channel, WorkerError

FAMILIES = ("flux2", "flux3")
WEIGHTS = (".gguf", ".safetensors")
START_SECONDS = 180
POLL_SECONDS = 0.25


def part(folder: Path, name: str) -> str:
    files = sorted(file for file in (folder / name).glob("*") if file.suffix.lower() in WEIGHTS)
    if len(files) != 1:
        raise WorkerError(f"{folder.name} needs exactly one weight file in its {name} folder, and has {len(files)}.")
    return str(files[0])


def picture(path: str) -> str:
    return base64.b64encode(Path(path).read_bytes()).decode("ascii")


def body(entry: dict, request: dict) -> dict:
    """One job as sd-server takes it."""
    guidance = request.get("guidance")
    if guidance is None:
        guidance = entry["guidance"]
    result = {
        "prompt": request["prompt"],
        "negative_prompt": request.get("negative_prompt") or "",
        "width": request["width"],
        "height": request["height"],
        "seed": request["seed"],
        "batch_count": 1,
        # A picture carries pixels and nothing else: no prompt, no model name.
        "embed_image_metadata": False,
        "output_format": "png",
        "sample_params": {
            "sample_method": "euler",
            "sample_steps": request["steps"],
            # A distilled model has no guidance of its own to scale.
            "guidance": {"txt_cfg": 1.0 if guidance is None else float(guidance)},
        },
    }
    mode = shared.mode_of(request)
    if mode == "edit":
        result["ref_images"] = [picture(path) for path in request["references"]]
    if mode == "image":
        result["init_image"] = picture(request["references"][0])
        # mflux counts how much of the source is kept, stable-diffusion.cpp how much is made anew.
        result["strength"] = round(1.0 - request["strength"], 4)
    return result


def size_of(references: list[str]) -> tuple[int, int]:
    if not references:
        return shared.DEFAULT_SIZE, shared.DEFAULT_SIZE
    from PIL import Image, ImageOps

    with Image.open(references[0]) as source:
        width, height = ImageOps.exif_transpose(source).size
    return max(256, width - width % 16), max(256, height - height % 16)


class Server:
    def __init__(self, binary: str, folder: Path) -> None:
        with socket.socket() as probe:
            probe.bind(("127.0.0.1", 0))
            self.port = probe.getsockname()[1]
        home = os.path.dirname(binary)
        self.process = subprocess.Popen(
            [
                binary,
                *("--listen-ip", "127.0.0.1", "--listen-port", str(self.port)),
                *("--diffusion-model", part(folder, "transformer")),
                *("--llm", part(folder, "text_encoder"), "--vae", part(folder, "vae")),
                *("--diffusion-fa", "--eager-load"),
            ],
            stdin=subprocess.DEVNULL,
            stdout=sys.stderr,
            stderr=sys.stderr,
            cwd=home,
            env={**os.environ, "LD_LIBRARY_PATH": home},
        )

    def call(self, method: str, route: str, payload: dict | None = None, timeout: float = 60) -> dict:
        connection = http.client.HTTPConnection("127.0.0.1", self.port, timeout=timeout)
        try:
            data = None if payload is None else json.dumps(payload)
            connection.request(method, route, data, {"content-type": "application/json"} if data else {})
            response = connection.getresponse()
            text = response.read().decode("utf-8", "replace")
        finally:
            connection.close()
        if response.status >= 400:
            raise WorkerError(f"The image engine answered {response.status}: {text[:300]}")
        return json.loads(text)

    def wait(self, stopping) -> None:
        deadline = time.monotonic() + START_SECONDS
        while time.monotonic() < deadline:
            if self.process.poll() is not None:
                raise WorkerError(
                    "The image engine stopped while loading the model. The card may be short of memory: close other "
                    "programs that use it and try again."
                )
            if stopping():
                raise WorkerError("Stopped while the model was loading.")
            try:
                self.call("GET", "/sdcpp/v1/capabilities", timeout=5)
                return
            except (OSError, http.client.HTTPException, ValueError):
                time.sleep(POLL_SECONDS)
        raise WorkerError(f"The image engine was not ready after {START_SECONDS} seconds.")

    def stop(self) -> None:
        if self.process.poll() is None:
            self.process.terminate()
            try:
                self.process.wait(5)
            except subprocess.TimeoutExpired:
                self.process.kill()
                self.process.wait()


class Worker(shared.Worker):
    """The command loop, cancelling and error reports are `worker.py`'s; loading and making pictures are not."""

    def __init__(self, channel: Channel, binary: str) -> None:
        super().__init__(channel)
        self.binary = binary
        self.server: Server | None = None

    def load(self, command: dict) -> None:
        folder = shared._folder(command.get("model_path"))
        variant = command.get("variant") or shared.detect(folder)
        entry = WIRED.get(variant)
        if entry is None or entry["family"] not in FAMILIES:
            raise WorkerError(f"{folder.name} cannot be run on this machine's image engine.")
        pixels = shared._number(command, "max_reference_pixels") or shared.MAX_REFERENCE_PIXELS
        self.target = {"path": str(folder), "entry": entry, "max_reference_pixels": int(pixels)}
        self.unload()
        self.channel.send("loading", model_path=str(folder), variant=variant, family=entry["family"])
        started = time.monotonic()
        self.server = Server(self.binary, folder)
        try:
            self.server.wait(lambda: self.orphaned)
        except BaseException:
            self.unload()
            raise
        seconds = round(time.monotonic() - started, 2)
        self.channel.send("loaded", seconds=seconds, variant=variant, family=entry["family"], reused=False)

    def unload(self) -> None:
        server, self.server = self.server, None
        if server:
            server.stop()

    def run(self, command: dict, job: str | None) -> None:
        if job is None:
            raise WorkerError("A job needs an id.")
        if self.server is None or self.target is None:
            raise WorkerError("No model has been loaded.")
        if command["cmd"] == "upscale":
            raise WorkerError("Upscaling is not available on this machine's image engine.")
        with self.lock:
            if job in self.cancelled:
                self.cancelled.discard(job)
                self.channel.send("cancelled", id=job)
                return
            self.job = job
        workspace: str | None = None
        try:
            entry = self.target["entry"]
            request = shared._generate_request(command)
            shared.check(entry, request)
            out = shared._out(command.get("out"))
            if request["references"]:
                request["references"], workspace = shared.fit_references(
                    request["references"], self.target["max_reference_pixels"]
                )
            if request["width"] is None:
                request["width"], request["height"] = size_of(request["references"])
            started = time.monotonic()
            made = self.follow(self.server.call("POST", "/sdcpp/v1/img_gen", body(entry, request))["id"])
            if made is None:
                self.channel.send("cancelled", id=job)
                return
            partial = f"{out}.part"
            Path(partial).write_bytes(made)
            os.replace(partial, out)
            self.channel.send(
                "done",
                id=job,
                path=out,
                seed=request["seed"],
                seconds=round(time.monotonic() - started, 2),
                # A PNG says its size at a fixed place, so what was really made is what is reported.
                width=int.from_bytes(made[16:20], "big"),
                height=int.from_bytes(made[20:24], "big"),
                steps=request["steps"],
            )
        finally:
            with self.lock:
                self.job = None
                self.cancelled.discard(job)
            if workspace:
                shutil.rmtree(workspace, ignore_errors=True)

    def follow(self, remote: str) -> bytes | None:
        """Watches a job to its end. Returns the PNG, or nothing when it was cancelled."""
        asked = False
        seen = -1
        while True:
            if self.server is None or self.server.process.poll() is not None:
                raise WorkerError("The image engine stopped while it was working.")
            if self.stopping() and not asked:
                asked = True
                self.server.call("POST", f"/sdcpp/v1/jobs/{remote}/cancel", {})
            state = self.server.call("GET", f"/sdcpp/v1/jobs/{remote}")
            status = state.get("status")
            if status == "completed":
                # Asked to stop at the very end: the picture is there, but nobody wants it.
                return None if asked else base64.b64decode(state["result"]["images"][0]["b64_json"])
            if status == "cancelled":
                return None
            if status == "failed":
                detail = (state.get("error") or {}).get("message") or "no reason given"
                raise WorkerError(f"The image engine could not make this picture: {detail}")
            progress = state.get("progress") or {}
            step, total = progress.get("completed"), progress.get("total")
            if progress.get("stage") == "sampling" and step is not None and total and step != seen:
                seen = step
                self.report(step, total)
            time.sleep(POLL_SECONDS)


def main() -> int:
    channel = Channel()
    binary = os.environ.get("BUNKER_SD_SERVER", "")
    if not os.path.isfile(binary):
        channel.send("error", message="The image engine is not installed. Run: bin/bunker setup images")
        return 1
    worker = Worker(channel, binary)
    # Told to end now: sd-server must not be left behind holding the card's memory.
    signal.signal(signal.SIGTERM, lambda *_: (worker.unload(), os._exit(143)))
    channel.send(
        "ready",
        mflux_version="stable-diffusion.cpp",
        families=list(FAMILIES),
        models=[key for key, entry in WIRED.items() if entry["family"] in FAMILIES],
    )
    commands: "queue.Queue[dict]" = queue.Queue()
    threading.Thread(target=shared.read_commands, args=(worker, commands), name="commands", daemon=True).start()
    try:
        while True:
            command = commands.get()
            if command.get("cmd") == "shutdown":
                break
            worker.handle(command)
    except Exception:  # noqa: BLE001 - said in the log; the app hears of it as the worker's exit
        traceback.print_exc()
        return 1
    finally:
        worker.unload()
    return 0


if __name__ == "__main__":
    sys.exit(main())
