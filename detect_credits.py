import sys
import cv2
import pytesseract
from pytesseract import Output

# --- CONFIGURATION ---
TOP_CROP_PERCENT = 0.12      # Remove top 12% (Browser chrome, show title)
BOTTOM_CROP_PERCENT = 0.0    # Keep full bottom (credits text often appears there)

STRONG_KEYWORDS = [
    "executive", "producer", "director", "cast", "stunts", "music", "story",
    "editors", "coordinator", "written", "screenplay", "animation", "supervisor",
    "productions", "produced", "created", "composer", "edited", "cinematography",
    "designers", "consultant", "associates", "international", "unit",
]


def extract_words(image, conf_threshold=40):
    """Run OCR on a preprocessed image and return list of (word, y_position) tuples."""
    data = pytesseract.image_to_data(image, output_type=Output.DICT)
    words = []
    for i in range(len(data['text'])):
        if int(data['conf'][i]) > conf_threshold and data['text'][i].strip():
            words.append((data['text'][i], data['top'][i]))
    return words


def is_end_credits(image_path):
    print(f"\n--- 1. Processing: {image_path} ---", flush=True)

    # 1. Load Image
    img = cv2.imread(image_path)
    if img is None:
        print("Error: Could not open image.", flush=True)
        return False

    # 2. Crop (only top — keep full bottom for credit text)
    h_full, w_full = img.shape[:2]
    y1 = int(h_full * TOP_CROP_PERCENT)
    y2 = int(h_full * (1.0 - BOTTOM_CROP_PERCENT))

    if y2 <= y1:
        print("Error: Crop settings removed the entire image!", flush=True)
        return False

    img_cropped = img[y1:y2, 0:w_full]
    print(f"   -> Cropped Top {int(TOP_CROP_PERCENT*100)}%, kept full bottom", flush=True)

    # 3. Resize for fast passes
    height, width = img_cropped.shape[:2]
    new_width = 800
    aspect_ratio = height / width
    new_height = int(new_width * aspect_ratio)
    img_resized = cv2.resize(img_cropped, (new_width, new_height))

    # 4. Preprocessing — multiple passes
    gray_small = cv2.cvtColor(img_resized, cv2.COLOR_BGR2GRAY)
    gray_full = cv2.cvtColor(img_cropped, cv2.COLOR_BGR2GRAY)

    # Pass 1: Otsu (light text on dark bg — standard credits)
    _, thresh_otsu = cv2.threshold(gray_small, 0, 255, cv2.THRESH_BINARY + cv2.THRESH_OTSU)

    # Pass 2: Inverted Otsu (handles some edge cases)
    _, thresh_inv = cv2.threshold(gray_small, 0, 255, cv2.THRESH_BINARY_INV + cv2.THRESH_OTSU)

    # Pass 3: Adaptive threshold on CLAHE enhanced (mixed lighting)
    clahe_small = cv2.createCLAHE(clipLimit=3.0, tileGridSize=(8, 8))
    enhanced_small = clahe_small.apply(gray_small)
    thresh_adaptive = cv2.adaptiveThreshold(
        enhanced_small, 255, cv2.ADAPTIVE_THRESH_GAUSSIAN_C, cv2.THRESH_BINARY, 15, 4
    )

    # Pass 4: Full resolution CLAHE + high threshold (catches light text on bright bg)
    clahe_full = cv2.createCLAHE(clipLimit=4.0, tileGridSize=(8, 8))
    enhanced_full = clahe_full.apply(gray_full)
    _, thresh_bright = cv2.threshold(enhanced_full, 180, 255, cv2.THRESH_BINARY)

    print("--- 2. Running OCR (4 passes)... ---", flush=True)

    # 5. Run OCR on all passes and merge (deduplicate by word+line)
    all_words = {}  # (word_lower, line_key) -> (word, y)

    for label, thresh_img, conf in [
        ("otsu", thresh_otsu, 40),
        ("inverted", thresh_inv, 40),
        ("adaptive", thresh_adaptive, 40),
        ("bright", thresh_bright, 30),  # lower confidence for hard pass
    ]:
        words = extract_words(thresh_img, conf_threshold=conf)
        # Scale y positions from full-res pass to match 800px-based line keys
        scale = 1.0 if label != "bright" else (new_height / gray_full.shape[0])
        for word, y in words:
            scaled_y = int(y * scale) if label == "bright" else y
            line_key = scaled_y // 20
            key = (word.lower(), line_key)
            if key not in all_words:
                all_words[key] = (word, scaled_y)

    # --- ANALYSIS ---
    detected_lines = {}
    keyword_match = False
    valid_word_count = 0

    for (word_lower, line_key), (word, y) in all_words.items():
        if line_key not in detected_lines:
            detected_lines[line_key] = []
        detected_lines[line_key].append(word)
        valid_word_count += 1

        # Only count words with 3+ chars to filter OCR noise
        if len(word) < 3:
            valid_word_count -= 1  # undo the increment above
            continue

        for kw in STRONG_KEYWORDS:
            # Exact substring match
            if kw in word_lower:
                keyword_match = True
                break
            # Fuzzy: first 4 chars of keyword in word (catches OCR mangles like "Execittive")
            if len(kw) >= 5 and len(word_lower) >= 5 and kw[:4] in word_lower:
                keyword_match = True
                break

    # --- PRINT DETECTED TEXT ---
    print("\n" + "=" * 40)
    print("      TEXT DETECTED")
    print("=" * 40)

    sorted_line_keys = sorted(detected_lines.keys())
    if len(sorted_line_keys) == 0:
        print("[No text detected]")
    else:
        for key in sorted_line_keys:
            line_text = " ".join(detected_lines[key])
            print(f"Line {key}: {line_text}")

    print("=" * 40 + "\n")

    # --- VERDICT ---
    is_credits = False
    num_visual_lines = len(detected_lines)

    # Case A: Wall of Text
    if valid_word_count > 15 and num_visual_lines > 4:
        print(f"VERDICT: Credits Detected (High density: {valid_word_count} words, {num_visual_lines} lines)")
        is_credits = True
    # Case B: Keywords
    elif keyword_match and valid_word_count > 3:
        print(f"VERDICT: Credits Detected (Keywords found, {valid_word_count} words)")
        is_credits = True
    # Case C: Sparse List
    elif valid_word_count > 8 and num_visual_lines > 5:
        print(f"VERDICT: Credits Detected (Vertical list: {valid_word_count} words, {num_visual_lines} lines)")
        is_credits = True
    else:
        print(f"VERDICT: Not Credits ({valid_word_count} words, {num_visual_lines} lines)")

    return is_credits


if __name__ == "__main__":
    if len(sys.argv) < 2:
        print("Usage: python detect_credits.py <image_path> [image_path2 ...]")
        sys.exit(1)

    for path in sys.argv[1:]:
        result = is_end_credits(path)
        print(f"Result: {result}\n")
