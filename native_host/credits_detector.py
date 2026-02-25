#!/Users/tannerje/conductor/workspaces/saskatoon/washington-v1/venv/bin/python3
import sys
import json
import struct
import base64
import io
import os

import time
import subprocess

import torch
import torch.nn as nn
from torchvision import transforms, models
from PIL import Image

# Path to model relative to this script
SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
MODEL_PATH = os.path.join(SCRIPT_DIR, "..", "model_output", "credits_detector.pt")
TRAINING_DATA_DIR = os.path.join(SCRIPT_DIR, "..", "training_data")

transform = transforms.Compose([
    transforms.Lambda(lambda img: img.convert("RGB")),
    transforms.Resize(256),
    transforms.CenterCrop(224),
    transforms.ToTensor(),
    transforms.Normalize(mean=[0.485, 0.456, 0.406], std=[0.229, 0.224, 0.225]),
])

model = None
idx_to_class = None


def load_model():
    global model, idx_to_class
    checkpoint = torch.load(MODEL_PATH, map_location="cpu", weights_only=False)
    model = models.mobilenet_v2(weights=None)
    model.classifier = nn.Sequential(
        nn.Dropout(p=0.5),
        nn.Linear(1280, 256),
        nn.ReLU(),
        nn.Dropout(p=0.3),
        nn.Linear(256, 2),
    )
    model.load_state_dict(checkpoint["model_state_dict"])
    model.eval()
    idx_to_class = {v: k for k, v in checkpoint["class_to_idx"].items()}


def predict(image_data_b64):
    image_bytes = base64.b64decode(image_data_b64)
    img = Image.open(io.BytesIO(image_bytes))
    input_tensor = transform(img).unsqueeze(0)
    with torch.no_grad():
        output = model(input_tensor)
        probs = torch.softmax(output, dim=1)[0]
        pred_idx = torch.argmax(probs).item()
    pred_class = idx_to_class[pred_idx]
    confidence = probs[pred_idx].item()
    return {
        "isCredits": pred_class == "credits",
        "confidence": round(confidence, 4),
        "class": pred_class,
    }


def read_message():
    raw_length = sys.stdin.buffer.read(4)
    if not raw_length:
        return None
    length = struct.unpack("@I", raw_length)[0]
    data = sys.stdin.buffer.read(length)
    return json.loads(data.decode("utf-8"))


def send_message(obj):
    encoded = json.dumps(obj).encode("utf-8")
    sys.stdout.buffer.write(struct.pack("@I", len(encoded)))
    sys.stdout.buffer.write(encoded)
    sys.stdout.buffer.flush()


def main():
    load_model()

    while True:
        message = read_message()
        if message is None:
            break

        try:
            if message.get("action") == "retrain":
                train_script = os.path.join(SCRIPT_DIR, "..", "train_model.py")
                proc = subprocess.run(
                    [sys.executable, train_script],
                    cwd=os.path.join(SCRIPT_DIR, ".."),
                    capture_output=True, text=True, timeout=600,
                )
                if proc.returncode == 0:
                    # Reload the updated model
                    load_model()
                    # Extract accuracy from output
                    output = proc.stdout
                    accuracy = ""
                    for line in output.splitlines():
                        if "Accuracy:" in line:
                            accuracy = line.strip()
                    send_message({"success": True, "accuracy": accuracy, "output": output[-2000:]})
                else:
                    send_message({"success": False, "error": proc.stderr[-1000:]})
            elif "imageData" in message:
                image_data = message["imageData"]
                # Save to training_data folder if requested
                if "saveAs" in message:
                    save_dir = os.path.join(TRAINING_DATA_DIR, message["saveAs"])
                    os.makedirs(save_dir, exist_ok=True)
                    filename = f"saskatoon-screenshot-{int(time.time() * 1000)}.png"
                    with open(os.path.join(save_dir, filename), "wb") as f:
                        f.write(base64.b64decode(image_data))
                result = predict(image_data)
                send_message(result)
            else:
                send_message({"error": "No imageData provided"})
        except Exception as e:
            send_message({"error": str(e)})


if __name__ == "__main__":
    main()
