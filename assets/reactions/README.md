# Facecam reaction clips

Drop short clips of your face into these folders. The renderer crops them to a circle (bottom-left) and picks one at random each time, so 2-4 takes per folder stops it looking repetitive. Any aspect ratio works; keep your face centred.

| Folder | When it plays | Length |
| --- | --- | --- |
| `idle/` (required) | Default: watching the clip, small natural movements, blinking, slight head tilts | 6-15 s each |
| `talk/` | While your voiceover plays. Record yourself actually saying random commentary, mouth moving naturally | 5-10 s each |
| `laugh/` | Funny moments | 2-4 s |
| `shock/` | "What did I just watch" | 2-4 s |
| `cringe/` | Second-hand embarrassment | 2-4 s |
| `confused/` | Squinting, head tilt | 2-4 s |
| `facepalm/` | Hand to face | 2-4 s |

Tips: same lighting, framing, top and background for every take (it should look like one continuous recording). Phone camera at eye level, window light in front of you. No sound needed.

If you'd rather use an AI clone of your face, generate the same set of clips in Higgsfield and drop them in, then set `"containsSyntheticMedia": true` in `config.json` (YouTube requires the disclosure for realistic AI people).
