import sys
import torch
import torch.nn as nn
from torchvision import transforms, models
from PIL import Image
from pathlib import Path

MODEL_PATH = "model_output/credits_detector.pt"

transform = transforms.Compose([
    transforms.Lambda(lambda img: img.convert("RGB")),
    transforms.Resize(256),
    transforms.CenterCrop(224),
    transforms.ToTensor(),
    transforms.Normalize(mean=[0.485, 0.456, 0.406], std=[0.229, 0.224, 0.225]),
])


def load_model(model_path):
    checkpoint = torch.load(model_path, map_location="cpu", weights_only=False)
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
    return model, idx_to_class


def predict(model, idx_to_class, image_path):
    img = Image.open(image_path)
    input_tensor = transform(img).unsqueeze(0)
    with torch.no_grad():
        output = model(input_tensor)
        probs = torch.softmax(output, dim=1)[0]
        pred_idx = torch.argmax(probs).item()
    return idx_to_class[pred_idx], probs[pred_idx].item(), {
        idx_to_class[i]: probs[i].item() for i in range(len(probs))
    }


def main():
    if len(sys.argv) < 2:
        print("Usage: python predict.py <image_path> [image_path2 ...]")
        sys.exit(1)

    model, idx_to_class = load_model(MODEL_PATH)

    for path in sys.argv[1:]:
        pred_class, confidence, all_probs = predict(model, idx_to_class, path)
        print(f"{Path(path).name}: {pred_class} ({confidence:.1%})")
        for cls, prob in all_probs.items():
            print(f"  {cls}: {prob:.4f}")


if __name__ == "__main__":
    main()
