# Bunker on Windows with an NVIDIA card

Bunker runs in a small Linux system of its own (WSL), called `Bunker`. You use it in your normal Windows browser. The models run on the graphics card.

It was built and tested on Windows 11 Pro with a GeForce RTX 5070 Ti (16 GB), a Core i5-14600K and 32 GB of memory. Other cards have not been tried.

## Set up

You need a current NVIDIA driver, WSL (`wsl --install --no-distribution`, as administrator, then restart Windows) and Git. In PowerShell:

```powershell
git clone --depth 1 --branch windows-nvidia https://github.com/manideep1108/bunker.git D:\Bunker\bunker
powershell -ExecutionPolicy Bypass -File D:\Bunker\bunker\windows\install.ps1 -Location D:\BunkerWSL -Share D:\Bunker\Files
```

`-Location` is where the Linux system, the engines and the models are kept. `-Share` is the Windows folder Bunker may use. Both can be left out. The script is safe to run again.

## Every day

Double-click `Bunker.cmd`. It starts Bunker if needed and opens it in your browser, signed in.

It also puts Bunker's icon in the system tray, by the clock. The dot is green when Bunker is on, grey when it is off and amber in between. Right-click it to open Bunker, turn it on or turn it off. Windows may keep the icon behind the `^` arrow: drag it out to always see it.

```powershell
.\windows\bunker.ps1 open              # the same as Bunker.cmd
.\windows\bunker.ps1 stop              # stop it, and every model it has loaded
.\windows\bunker.ps1 share D:\Papers   # let Bunker use one more folder
.\windows\bunker.ps1 status
.\windows\bunker.ps1 logs
```

Bunker holds memory on the card while a model is loaded. Turn it off before a game.

## Use it from Claude Code

`mcp.ts` gives Claude Code four tools, so it can hand work to the models here: `bunker_digest` reads many files and reports on them, `bunker_research` searches the web and writes a report, `bunker_ask` sends one question, and `bunker_result` collects a run that took longer than 50 seconds. It needs Node 24 on Windows.

```powershell
claude mcp add --scope user bunker -- node D:\Bunker\bunker\windows\mcp.ts
```

Claude decides when to use them, or you can ask: "use Bunker for this". When Bunker is off, the tools say so and Claude does the work itself. They read files and change none, and leave out files that usually hold keys. File contents stay on this computer; the finished text goes to Claude. Every research run and every digest read in parts is kept under Swarms as "From Claude", with the text it read, until you delete it.

A digest that answers a question reads the whole text in one go when it fits the model, which is up to about 150,000 to 240,000 characters. Longer text, and a digest that must list every item, is read in small parts. On two of Bunker's own documents, Qwen3.5 9B answered 14 of 14 questions from the whole text, against 10 or 11 from parts. A whole reading does not appear under Swarms, and it cannot be stopped once it has started.

A small model misses things. On a 100,000-character document it found 52 to 54 of 54 entries, and it can get the meaning of a sentence wrong. Do not hand it anything that needs judgement.

## Your files

Bunker cannot see your Windows drives. It sees only the folders you share, under `~/Windows/` in its folder chooser: `D:\Papers` becomes `~/Windows/Papers`. An agent can change files in a folder you share once you open that folder in a conversation, so share copies of anything you cannot lose.

To stop sharing a folder, remove its line from `/etc/fstab` and restart the system. `~/Windows/<name>` is the folder itself and not a copy, so do not delete it to stop sharing:

```powershell
wsl -d Bunker -u root nano /etc/fstab
wsl --terminate Bunker
```

Its own files are at `\\wsl.localhost\Bunker\home\bunker\Bunker\data` in File Explorer.

## What runs what

| For                  | Program                                 | Runs on   | Model                            |
| -------------------- | --------------------------------------- | --------- | -------------------------------- |
| Chat, Work, Code     | llama.cpp (CUDA)                        | the card  | any GGUF model from Models       |
| Search in your files | llama.cpp (CUDA)                        | the card  | EmbeddingGemma 2, Qwen3 Reranker |
| Pictures             | stable-diffusion.cpp (CUDA)             | the card  | FLUX.2 Klein 4B                  |
| Dictation            | onnx-asr                                | processor | Parakeet 0.6B v3                 |
| Read aloud           | kokoro-onnx                             | processor | Kokoro 82M                       |
| Agent commands       | bubblewrap, in place of macOS's sandbox |           |                                  |

## What is different from the Mac

- **Phone access is off.** Other devices cannot reach a WSL system without changes to Windows' network and firewall settings, so Bunker refuses the switch and says why.
- **Apple Reminders, Apple Calendar, Bunker.app and notifications** are not there. Reminders arrive in Bunker's Inbox.
- **"Your voice" training** and **enlarging pictures** are not there: both need programs made for Apple's chips.
- **MLX models** do not run. The Models pane offers GGUF files only.

## Remove it

`wsl --unregister Bunker` deletes the Linux system with your conversations, files and models in it. Folders you shared stay as they are.
