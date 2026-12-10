import json
import os
import re
import sys
import subprocess

import numpy as np
import torch
from transformers import ClapModel, ClapProcessor


MODEL = "laion/larger_clap_music_and_speech"
REVISION = "195c3a3e68faebb3e2088b9a79e79b43ddbda76b"
GENRES = [
    "ambient", "blues", "classical", "country", "dance", "disco",
    "electronic", "folk", "funk", "hip hop", "jazz", "metal", "pop",
    "punk", "reggae", "rock", "soul", "techno",
]
GENRE_ALIASES = {
    "hiphop": "hip hop",
    "electronica": "electronic",
    "edm": "electronic",
}


def normalize_genre(value):
    normalized = re.sub(r"[^a-z0-9]+", " ", value.lower()).strip()
    normalized = " ".join(normalized.split())
    return GENRE_ALIASES.get(normalized, normalized)


def extract_audio_features(path, duration, model, processor):
    segment_length = 10
    latest_start = max(0, duration - segment_length)
    starts = sorted({round(latest_start * ratio, 3) for ratio in (0.1, 0.5, 0.9)})
    embeddings = []
    for start in starts:
        result = subprocess.run(
            ["ffmpeg", "-nostdin", "-v", "error", "-ss", str(start), "-i", path,
             "-t", str(segment_length), "-ac", "1", "-ar", "48000", "-f", "f32le", "pipe:1"],
            check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=60,
        )
        samples = np.frombuffer(result.stdout, dtype="<f4")
        if samples.size < 4800 or not np.isfinite(samples).all() or np.max(np.abs(samples)) < 1e-6:
            continue
        inputs = processor(audios=samples, sampling_rate=48000, return_tensors="pt")
        with torch.inference_mode():
            embeddings.append(torch.nn.functional.normalize(model.get_audio_features(**inputs), dim=-1)[0])
    if not embeddings:
        raise ValueError("No usable audio segments were found")
    return torch.nn.functional.normalize(torch.stack(embeddings).mean(dim=0, keepdim=True), dim=-1)


def main():
    torch.set_num_threads(min(4, os.cpu_count() or 1))
    model = ClapModel.from_pretrained(MODEL, revision=REVISION).eval()
    processor = ClapProcessor.from_pretrained(MODEL, revision=REVISION)
    with torch.inference_mode():
        texts = processor(text=[f"This is a {genre} music recording." for genre in GENRES],
                          padding=True, return_tensors="pt")
        text_features = torch.nn.functional.normalize(model.get_text_features(**texts), dim=-1)

    for line in sys.stdin:
        try:
            request = json.loads(line)
            path = request["path"]
            duration = float(request["duration"])
            if not np.isfinite(duration) or duration < 0:
                raise ValueError("Track duration is invalid")
            raw_tagged_genres = request.get("taggedGenres", [])
            if not isinstance(raw_tagged_genres, list):
                raise ValueError("Tagged genres are invalid")
            tagged_genres = [
                tag.strip()[:128]
                for tag in raw_tagged_genres
                if isinstance(tag, str) and tag.strip()
            ][:20]
            audio_features = extract_audio_features(path, duration, model, processor)
            with torch.inference_mode():
                scores = (audio_features @ text_features.T)[0]
            order = torch.argsort(scores, descending=True)
            best_index, second_index = int(order[0]), int(order[1])
            genre = GENRES[best_index]
            comparable_tag_genres = {
                normalized
                for normalized in (normalize_genre(tag) for tag in tagged_genres)
                if normalized in GENRES
            }
            tagged_genre_score = max(
                (float(scores[GENRES.index(tag)]) for tag in comparable_tag_genres),
                default=-1.0,
            )
            response = {
                "embedding": audio_features[0].tolist(),
                "genre": genre,
                "genreScore": float(scores[best_index]),
                "genreMargin": float(scores[best_index] - scores[second_index]),
                "taggedGenreScore": tagged_genre_score,
                "hasComparableTaggedGenre": bool(comparable_tag_genres),
                "genreTagAgreement": genre in comparable_tag_genres,
            }
        except (ValueError, KeyError, subprocess.SubprocessError) as error:
            response = {"error": str(error)}
        print(json.dumps(response, allow_nan=False), flush=True)


if __name__ == "__main__":
    main()
