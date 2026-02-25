import os
import copy
import shutil
from pathlib import Path
from dataclasses import dataclass

import numpy as np
import torch
import torch.nn as nn
import torch.optim as optim
from torch.utils.data import DataLoader, Subset
from torchvision import datasets, transforms, models
from sklearn.model_selection import StratifiedShuffleSplit
from sklearn.metrics import accuracy_score, precision_score, recall_score, f1_score, confusion_matrix

SEED = 42
torch.manual_seed(SEED)
np.random.seed(SEED)


@dataclass
class Config:
    data_dir: str = "training_data"
    output_dir: str = "model_output"
    image_size: int = 224
    batch_size: int = 8
    num_epochs: int = 30
    learning_rate: float = 1e-4
    weight_decay: float = 1e-4
    patience: int = 7
    val_split: float = 0.2
    num_workers: int = 0
    freeze_until_layer: int = 14
    dropout: float = 0.5
    device: str = "mps" if torch.backends.mps.is_available() else "cpu"


train_transform = transforms.Compose([
    transforms.Lambda(lambda img: img.convert("RGB")),
    transforms.RandomResizedCrop(224, scale=(0.7, 1.0), ratio=(0.9, 1.1)),
    transforms.RandomHorizontalFlip(p=0.5),
    transforms.RandomRotation(degrees=5),
    transforms.ColorJitter(brightness=0.3, contrast=0.3, saturation=0.2, hue=0.05),
    transforms.RandomGrayscale(p=0.1),
    transforms.GaussianBlur(kernel_size=3, sigma=(0.1, 1.0)),
    transforms.ToTensor(),
    transforms.Normalize(mean=[0.485, 0.456, 0.406], std=[0.229, 0.224, 0.225]),
    transforms.RandomErasing(p=0.2, scale=(0.02, 0.15)),
])

val_transform = transforms.Compose([
    transforms.Lambda(lambda img: img.convert("RGB")),
    transforms.Resize(256),
    transforms.CenterCrop(224),
    transforms.ToTensor(),
    transforms.Normalize(mean=[0.485, 0.456, 0.406], std=[0.229, 0.224, 0.225]),
])


def create_data_loaders(config):
    full_dataset = datasets.ImageFolder(config.data_dir)
    targets = [s[1] for s in full_dataset.samples]

    splitter = StratifiedShuffleSplit(n_splits=1, test_size=config.val_split, random_state=SEED)
    train_idx, val_idx = next(splitter.split(np.zeros(len(targets)), targets))

    train_dataset = datasets.ImageFolder(config.data_dir, transform=train_transform)
    val_dataset = datasets.ImageFolder(config.data_dir, transform=val_transform)

    train_subset = Subset(train_dataset, train_idx)
    val_subset = Subset(val_dataset, val_idx)

    train_loader = DataLoader(train_subset, batch_size=config.batch_size, shuffle=True,
                              num_workers=config.num_workers, pin_memory=True)
    val_loader = DataLoader(val_subset, batch_size=config.batch_size, shuffle=False,
                            num_workers=config.num_workers, pin_memory=True)

    return train_loader, val_loader, full_dataset.class_to_idx


def create_model(config, num_classes=2):
    model = models.mobilenet_v2(weights=models.MobileNet_V2_Weights.IMAGENET1K_V1)

    for i, child in enumerate(model.features):
        if i < config.freeze_until_layer:
            for param in child.parameters():
                param.requires_grad = False

    model.classifier = nn.Sequential(
        nn.Dropout(p=config.dropout),
        nn.Linear(1280, 256),
        nn.ReLU(),
        nn.Dropout(p=0.3),
        nn.Linear(256, num_classes),
    )

    return model.to(config.device)


def train_model(model, train_loader, val_loader, config):
    criterion = nn.CrossEntropyLoss()
    optimizer = optim.Adam(
        filter(lambda p: p.requires_grad, model.parameters()),
        lr=config.learning_rate,
        weight_decay=config.weight_decay,
    )
    scheduler = optim.lr_scheduler.ReduceLROnPlateau(optimizer, mode="min", factor=0.5, patience=3)

    best_val_acc = 0.0
    best_model_weights = copy.deepcopy(model.state_dict())
    epochs_without_improvement = 0

    for epoch in range(config.num_epochs):
        # Train
        model.train()
        train_loss, train_correct, train_total = 0.0, 0, 0
        for inputs, labels in train_loader:
            inputs, labels = inputs.to(config.device), labels.to(config.device)
            optimizer.zero_grad()
            outputs = model(inputs)
            loss = criterion(outputs, labels)
            loss.backward()
            optimizer.step()
            _, preds = torch.max(outputs, 1)
            train_loss += loss.item() * inputs.size(0)
            train_correct += (preds == labels).sum().item()
            train_total += inputs.size(0)

        # Validate
        model.eval()
        val_loss, val_correct, val_total = 0.0, 0, 0
        with torch.no_grad():
            for inputs, labels in val_loader:
                inputs, labels = inputs.to(config.device), labels.to(config.device)
                outputs = model(inputs)
                loss = criterion(outputs, labels)
                _, preds = torch.max(outputs, 1)
                val_loss += loss.item() * inputs.size(0)
                val_correct += (preds == labels).sum().item()
                val_total += inputs.size(0)

        t_loss = train_loss / train_total
        t_acc = train_correct / train_total
        v_loss = val_loss / val_total
        v_acc = val_correct / val_total
        lr = optimizer.param_groups[0]["lr"]

        scheduler.step(v_loss)

        print(f"Epoch {epoch+1:3d}/{config.num_epochs} | "
              f"Train Loss: {t_loss:.4f}  Acc: {t_acc:.4f} | "
              f"Val Loss: {v_loss:.4f}  Acc: {v_acc:.4f} | LR: {lr:.2e}")

        if v_acc > best_val_acc:
            best_val_acc = v_acc
            best_model_weights = copy.deepcopy(model.state_dict())
            epochs_without_improvement = 0
            print(f"  >> New best val accuracy: {v_acc:.4f}")
        else:
            epochs_without_improvement += 1
            if epochs_without_improvement >= config.patience:
                print(f"\nEarly stopping after {epoch+1} epochs")
                break

    model.load_state_dict(best_model_weights)
    return model


def evaluate_model(model, val_loader, class_to_idx, config):
    model.eval()
    all_preds, all_labels = [], []

    with torch.no_grad():
        for inputs, labels in val_loader:
            inputs = inputs.to(config.device)
            outputs = model(inputs)
            _, preds = torch.max(outputs, 1)
            all_preds.extend(preds.cpu().numpy())
            all_labels.extend(labels.numpy())

    all_preds = np.array(all_preds)
    all_labels = np.array(all_labels)
    idx_to_class = {v: k for k, v in class_to_idx.items()}

    print("\n" + "=" * 50)
    print("EVALUATION RESULTS")
    print("=" * 50)
    print(f"Accuracy:  {accuracy_score(all_labels, all_preds):.4f}")
    print(f"Precision: {precision_score(all_labels, all_preds, pos_label=0, zero_division=0):.4f}")
    print(f"Recall:    {recall_score(all_labels, all_preds, pos_label=0, zero_division=0):.4f}")
    print(f"F1 Score:  {f1_score(all_labels, all_preds, pos_label=0, zero_division=0):.4f}")

    cm = confusion_matrix(all_labels, all_preds)
    print(f"\nConfusion Matrix:")
    print(f"                  Pred {idx_to_class[0]:>12s}  Pred {idx_to_class[1]:>12s}")
    print(f"True {idx_to_class[0]:>12s}  {cm[0][0]:5d}            {cm[0][1]:5d}")
    print(f"True {idx_to_class[1]:>12s}  {cm[1][0]:5d}            {cm[1][1]:5d}")

    return all_preds, all_labels


def save_misclassified(val_loader, all_preds, all_labels, class_to_idx, config):
    misclassified_dir = Path(config.output_dir) / "misclassified"
    misclassified_dir.mkdir(parents=True, exist_ok=True)

    idx_to_class = {v: k for k, v in class_to_idx.items()}
    subset = val_loader.dataset
    parent_dataset = subset.dataset

    count = 0
    for i, idx in enumerate(subset.indices):
        if all_preds[i] != all_labels[i]:
            filepath = parent_dataset.samples[idx][0]
            true_label = idx_to_class[all_labels[i]]
            pred_label = idx_to_class[int(all_preds[i])]
            filename = Path(filepath).name
            dest = misclassified_dir / f"true_{true_label}__pred_{pred_label}__{filename}"
            shutil.copy2(filepath, dest)
            count += 1
            print(f"  Misclassified: {filename} (true={true_label}, pred={pred_label})")

    if count == 0:
        print("  No misclassified images!")
    else:
        print(f"\n{count} misclassified images saved to {misclassified_dir}/")


def save_model(model, class_to_idx, config):
    output_dir = Path(config.output_dir)
    output_dir.mkdir(parents=True, exist_ok=True)

    # PyTorch checkpoint
    pt_path = output_dir / "credits_detector.pt"
    torch.save({
        "model_state_dict": model.state_dict(),
        "class_to_idx": class_to_idx,
        "image_size": config.image_size,
        "model_arch": "mobilenet_v2",
    }, pt_path)
    pt_size = pt_path.stat().st_size / (1024 * 1024)
    print(f"PyTorch model saved: {pt_path} ({pt_size:.1f} MB)")



def main():
    config = Config()

    print("=" * 50)
    print("Saskatoon Credits Detector — Training")
    print("=" * 50)
    print(f"Device:      {config.device}")
    print(f"Image size:  {config.image_size}x{config.image_size}")
    print(f"Batch size:  {config.batch_size}")
    print(f"Max epochs:  {config.num_epochs}")
    print(f"LR:          {config.learning_rate}")
    print(f"Early stop:  patience={config.patience}")
    print()

    train_loader, val_loader, class_to_idx = create_data_loaders(config)
    print(f"Classes: {class_to_idx}")
    print(f"Training samples:   {len(train_loader.dataset)}")
    print(f"Validation samples: {len(val_loader.dataset)}")

    model = create_model(config)
    trainable = sum(p.numel() for p in model.parameters() if p.requires_grad)
    total = sum(p.numel() for p in model.parameters())
    print(f"Parameters: {trainable:,} trainable / {total:,} total ({100*trainable/total:.1f}%)")
    print()

    model = train_model(model, train_loader, val_loader, config)

    preds, labels = evaluate_model(model, val_loader, class_to_idx, config)

    print("\nMisclassified images:")
    save_misclassified(val_loader, preds, labels, class_to_idx, config)

    print()
    save_model(model, class_to_idx, config)
    print("\nDone!")


if __name__ == "__main__":
    main()
