# Fidelity report

Sample: *8 Interactive UI Designs* (Figma Community file, 134 MB, 23,767 layers): every screen-sized frame.
Each generated `index.html` is laid out in Edge and every element's box is compared with the layout Figma stored in the file.

Generated with `npm run fidelity -- design.fig --limit 40` and `… --pin-text`.

## Fonts as-is (the design's fonts are not installed → fallback font)

| Frame | Size | Nodes | Geometry ≤2px | ≤8px | Median err | Text | Broken assets | SSIM vs render | Fonts |
|---|---|---|---|---|---|---|---|---|---|
| 4:15930 Thumbnail | 1833x1080 | 20 | 93.3% | 100% | 0.0px | 100% | 0/7 | 0.818 | Inter |
| 4:17343 Let's connect | 1833x1080 | 24 | 60.9% | 91.3% | 1.2px | 100% | 0/2 | 0.942 | Satoshi (not installed), Inter |
| 1:998 MacBook Pro 14" - 3 | 1512x1485 | 1 | 100% | 100% | 0.0px | 100% | 0/0 | 1 |  |
| 1:814 MacBook Pro 14" - 2 | 1512x1485 | 146 | 91.3% | 97.8% | 0.0px | 100% | 0/85 | 0.703 | Inter, IBM Plex Serif (not installed), Satoshi (not installed), Crimson Text (not installed) |
| 1:31848 Frame 299 | 1512x1062 | 720 | 93.9% | 99.8% | 0.2px | 100% | 0/275 | 0.89 | Roboto (not installed), Satoshi (not installed), Inter |
| 1:40103 MacBook Pro 14" - 5 | 1270x3441 | 1 | 100% | 100% | 0.0px | 100% | 0/0 | 1 |  |
| 1:40104 MacBook Pro 14" - 4 | 1270x3441 | 1 | 100% | 100% | 0.0px | 100% | 0/0 | 1 |  |
| 1:40105 MacBook Pro 14" - 10 | 1270x3441 | 379 | 95.8% | 98.6% | 0.0px | 100% | 0/194 | 0.848 | Satoshi (not installed), Zen Dots (not installed) |
| 2:17320 MacBook Pro 14" - 11 | 1512x4296 | 116 | 60.6% | 66.1% | 0.0px | 100% | 0/27 | 0.598 | Montserrat (not installed), Clash Display (not installed), Inter, Zen Dots (not installed) |
| 2:17715 8 | 2112x1600 | 22 | 88.9% | 88.9% | 0.0px | 100% | 0/1 | 0.882 | Satoshi (not installed), Inter |
| 2:16286 iPhone 13 Mockup | 786x1481 | 4 | 100% | 100% | 0.0px | 100% | 0/3 | 0.994 |  |
| 1:21551 MacBook Pro 14" - 6 | 1512x4200 | 1 | 100% | 100% | 0.0px | 100% | 0/0 | 1 |  |
| 1:21552 MacBook Pro 14" - 5 | 1512x4200 | 1 | 100% | 100% | 0.0px | 100% | 0/0 | 1 |  |
| 1:21553 MacBook Pro 14" - 4 | 1512x4200 | 352 | 84.1% | 91.9% | 1.0px | 100% | 0/41 | 0.505 | Satoshi (not installed), Zen Dots (not installed), Inter |
| 1:24077 4 | 2112x1600 | 10 | 88.9% | 100% | 0.0px | 100% | 0/2 | 0.426 | Satoshi (not installed), Inter |
| 1:623 MacBook Pro 14" - 2 | 1512x1485 | 146 | 91.3% | 97.8% | 0.0px | 100% | 0/85 | 0.703 | Inter, IBM Plex Serif (not installed), Satoshi (not installed), Crimson Text (not installed) |
| 1:22658 MacBook Pro 14" - 3 | 1512x4200 | 352 | 84.1% | 91.9% | 1.0px | 100% | 0/41 | 0.505 | Satoshi (not installed), Zen Dots (not installed), Inter |
| 1:25655 MacBook Pro 14" - 9 | 1801x2895 | 355 | 94.7% | 96% | 0.0px | 100% | 0/37 | 0.516 | Inter, Lalezar (not installed), Zen Dots (not installed) |
| 1:33006 MacBook Pro 14" - 7 | 1512x982 | 690 | 93.5% | 99.8% | 0.2px | 100% | 0/261 | 0.882 | Satoshi (not installed), Inter |
| 1:33529 MacBook Pro 14" - 8 | 1512x982 | 661 | 93.6% | 99.8% | 0.2px | 100% | 0/260 | 0.89 | Satoshi (not installed), Inter |
| 1:42499 MacBook Pro 14" - 10 | 1512x4096 | 379 | 95.5% | 98% | 0.0px | 100% | 0/194 | 0.843 | Satoshi (not installed), Zen Dots (not installed) |
| 1:45889 iPhone 13 mini - 3 | 375x812 | 6 | 83.3% | 83.3% | 0.0px | 100% | 0/2 | 0.955 | Zen Dots (not installed) |
| 1:45909 iPhone 13 mini - 5 | 375x812 | 6 | 83.3% | 83.3% | 0.0px | 100% | 0/2 | 0.961 | Zen Dots (not installed) |
| 1:45923 iPhone 13 mini - 6 | 375x812 | 6 | 83.3% | 83.3% | 0.0px | 100% | 0/2 | 0.961 | Zen Dots (not installed) |
| 1:45937 iPhone 13 mini - 7 | 375x812 | 42 | 95.2% | 97.6% | 0.0px | 100% | 0/26 | 0.681 | Zen Dots (not installed), Satoshi (not installed) |
| 1:46278 iPhone 13 mini - 14 | 375x812 | 93 | 96.8% | 98.9% | 0.0px | 100% | 0/66 | 0.777 | Zen Dots (not installed), Satoshi (not installed) |
| 1:46770 iPhone 13 mini - 20 | 375x812 | 59 | 96.6% | 98.3% | 0.0px | 100% | 0/42 | 0.689 | Zen Dots (not installed), Satoshi (not installed) |
| 1:47166 iPhone 13 mini - 21 | 375x812 | 192 | 96.9% | 99% | 0.0px | 100% | 0/162 | 0.777 | Zen Dots (not installed), Satoshi (not installed), Manrope (not installed) |
| 1:47645 iPhone 13 mini - 22 | 375x812 | 214 | 97.2% | 99.1% | 0.0px | 100% | 0/183 | 0.768 | Zen Dots (not installed), Satoshi (not installed), Manrope (not installed) |
| 1:48217 iPhone 13 mini - 23 | 375x812 | 217 | 94.9% | 98.1% | 0.0px | 100% | 0/166 | 0.801 | Zen Dots (not installed), Satoshi (not installed), Manrope (not installed) |
| 1:48573 iPhone 13 mini - 24 | 375x812 | 70 | 89.6% | 97% | 0.0px | 100% | 0/30 | 0.738 | Zen Dots (not installed), Satoshi (not installed) |
| 1:48712 iPhone 13 mini - 25 | 375x812 | 92 | 89.9% | 97.8% | 0.0px | 100% | 0/34 | 0.837 | Zen Dots (not installed), Satoshi (not installed), Inter |
| 1:48860 iPhone 13 mini - 26 | 375x812 | 60 | 84.2% | 96.5% | 0.1px | 100% | 0/10 | 0.79 | Zen Dots (not installed), Satoshi (not installed), Inter |
| 1:48914 iPhone 13 mini - 27 | 375x812 | 94 | 89% | 97.8% | 0.0px | 100% | 0/34 | 0.79 | Zen Dots (not installed), Satoshi (not installed), Inter |
| 1:49064 iPhone 13 mini - 28 | 375x812 | 60 | 84.2% | 96.5% | 0.1px | 100% | 0/10 | 0.79 | Zen Dots (not installed), Satoshi (not installed), Inter |
| 1:49118 iPhone 13 mini - 13 | 375x812 | 39 | 97.4% | 100% | 0.0px | 100% | 0/25 | 0.773 | Satoshi (not installed) |
| 2:16303 MacBook Pro 14" - 11 | 1512x4296 | 116 | 60.6% | 66.1% | 0.0px | 100% | 0/27 | 0.598 | Montserrat (not installed), Clash Display (not installed), Inter, Zen Dots (not installed) |
| 2:17554 MacBook Pro 14" - 4 | 3406x2212 | 55 | 66.7% | 66.7% | 0.0px | 100% | 0/1 | 0.609 | Inter |

## Text boxes pinned to Figma's measured size (`--pin-text`)

| Frame | Size | Nodes | Geometry ≤2px | ≤8px | Median err | Text | Broken assets | SSIM vs render | Fonts |
|---|---|---|---|---|---|---|---|---|---|
| 4:15930 Thumbnail | 1833x1080 | 20 | 100% | 100% | 0.0px | 100% | 0/7 | 0.818 | Inter |
| 4:17343 Let's connect | 1833x1080 | 24 | 100% | 100% | 1.0px | 100% | 0/2 | 0.943 | Satoshi (not installed), Inter |
| 1:998 MacBook Pro 14" - 3 | 1512x1485 | 1 | 100% | 100% | 0.0px | 100% | 0/0 | 1 |  |
| 1:814 MacBook Pro 14" - 2 | 1512x1485 | 146 | 100% | 100% | 0.0px | 100% | 0/85 | 0.703 | Inter, IBM Plex Serif (not installed), Satoshi (not installed), Crimson Text (not installed) |
| 1:31848 Frame 299 | 1512x1062 | 720 | 100% | 100% | 0.0px | 100% | 0/275 | 0.889 | Roboto (not installed), Satoshi (not installed), Inter |
| 1:40103 MacBook Pro 14" - 5 | 1270x3441 | 1 | 100% | 100% | 0.0px | 100% | 0/0 | 1 |  |
| 1:40104 MacBook Pro 14" - 4 | 1270x3441 | 1 | 100% | 100% | 0.0px | 100% | 0/0 | 1 |  |
| 1:40105 MacBook Pro 14" - 10 | 1270x3441 | 379 | 100% | 100% | 0.0px | 100% | 0/194 | 0.853 | Satoshi (not installed), Zen Dots (not installed) |
| 2:17320 MacBook Pro 14" - 11 | 1512x4296 | 116 | 95.4% | 95.4% | 0.0px | 100% | 0/27 | 0.6 | Montserrat (not installed), Clash Display (not installed), Inter, Zen Dots (not installed) |
| 2:17715 8 | 2112x1600 | 22 | 100% | 100% | 0.0px | 100% | 0/1 | 0.882 | Satoshi (not installed), Inter |
| 2:16286 iPhone 13 Mockup | 786x1481 | 4 | 100% | 100% | 0.0px | 100% | 0/3 | 0.994 |  |
| 1:21551 MacBook Pro 14" - 6 | 1512x4200 | 1 | 100% | 100% | 0.0px | 100% | 0/0 | 1 |  |
| 1:21552 MacBook Pro 14" - 5 | 1512x4200 | 1 | 100% | 100% | 0.0px | 100% | 0/0 | 1 |  |
| 1:21553 MacBook Pro 14" - 4 | 1512x4200 | 352 | 97.4% | 97.4% | 0.0px | 100% | 0/41 | 0.507 | Satoshi (not installed), Zen Dots (not installed), Inter |
| 1:24077 4 | 2112x1600 | 10 | 100% | 100% | 0.0px | 100% | 0/2 | 0.426 | Satoshi (not installed), Inter |
| 1:623 MacBook Pro 14" - 2 | 1512x1485 | 146 | 100% | 100% | 0.0px | 100% | 0/85 | 0.703 | Inter, IBM Plex Serif (not installed), Satoshi (not installed), Crimson Text (not installed) |
| 1:22658 MacBook Pro 14" - 3 | 1512x4200 | 352 | 97.4% | 97.4% | 0.0px | 100% | 0/41 | 0.507 | Satoshi (not installed), Zen Dots (not installed), Inter |
| 1:25655 MacBook Pro 14" - 9 | 1801x2895 | 355 | 99.3% | 99.3% | 0.0px | 100% | 0/37 | 0.529 | Inter, Lalezar (not installed), Zen Dots (not installed) |
| 1:33006 MacBook Pro 14" - 7 | 1512x982 | 690 | 100% | 100% | 0.0px | 100% | 0/261 | 0.881 | Satoshi (not installed), Inter |
| 1:33529 MacBook Pro 14" - 8 | 1512x982 | 661 | 99.6% | 100% | 0.0px | 100% | 0/260 | 0.891 | Satoshi (not installed), Inter |
| 1:42499 MacBook Pro 14" - 10 | 1512x4096 | 379 | 100% | 100% | 0.0px | 100% | 0/194 | 0.847 | Satoshi (not installed), Zen Dots (not installed) |
| 1:45889 iPhone 13 mini - 3 | 375x812 | 6 | 100% | 100% | 0.0px | 100% | 0/2 | 0.955 | Zen Dots (not installed) |
| 1:45909 iPhone 13 mini - 5 | 375x812 | 6 | 100% | 100% | 0.0px | 100% | 0/2 | 0.961 | Zen Dots (not installed) |
| 1:45923 iPhone 13 mini - 6 | 375x812 | 6 | 100% | 100% | 0.0px | 100% | 0/2 | 0.961 | Zen Dots (not installed) |
| 1:45937 iPhone 13 mini - 7 | 375x812 | 42 | 100% | 100% | 0.0px | 100% | 0/26 | 0.681 | Zen Dots (not installed), Satoshi (not installed) |
| 1:46278 iPhone 13 mini - 14 | 375x812 | 93 | 100% | 100% | 0.0px | 100% | 0/66 | 0.777 | Zen Dots (not installed), Satoshi (not installed) |
| 1:46770 iPhone 13 mini - 20 | 375x812 | 59 | 100% | 100% | 0.0px | 100% | 0/42 | 0.689 | Zen Dots (not installed), Satoshi (not installed) |
| 1:47166 iPhone 13 mini - 21 | 375x812 | 192 | 100% | 100% | 0.0px | 100% | 0/162 | 0.777 | Zen Dots (not installed), Satoshi (not installed), Manrope (not installed) |
| 1:47645 iPhone 13 mini - 22 | 375x812 | 214 | 100% | 100% | 0.0px | 100% | 0/183 | 0.768 | Zen Dots (not installed), Satoshi (not installed), Manrope (not installed) |
| 1:48217 iPhone 13 mini - 23 | 375x812 | 217 | 99.5% | 99.5% | 0.0px | 100% | 0/166 | 0.801 | Zen Dots (not installed), Satoshi (not installed), Manrope (not installed) |
| 1:48573 iPhone 13 mini - 24 | 375x812 | 70 | 100% | 100% | 0.0px | 100% | 0/30 | 0.74 | Zen Dots (not installed), Satoshi (not installed) |
| 1:48712 iPhone 13 mini - 25 | 375x812 | 92 | 100% | 100% | 0.0px | 100% | 0/34 | 0.837 | Zen Dots (not installed), Satoshi (not installed), Inter |
| 1:48860 iPhone 13 mini - 26 | 375x812 | 60 | 100% | 100% | 0.0px | 100% | 0/10 | 0.792 | Zen Dots (not installed), Satoshi (not installed), Inter |
| 1:48914 iPhone 13 mini - 27 | 375x812 | 94 | 100% | 100% | 0.0px | 100% | 0/34 | 0.792 | Zen Dots (not installed), Satoshi (not installed), Inter |
| 1:49064 iPhone 13 mini - 28 | 375x812 | 60 | 100% | 100% | 0.0px | 100% | 0/10 | 0.792 | Zen Dots (not installed), Satoshi (not installed), Inter |
| 1:49118 iPhone 13 mini - 13 | 375x812 | 39 | 100% | 100% | 0.0px | 100% | 0/25 | 0.773 | Satoshi (not installed) |
| 2:16303 MacBook Pro 14" - 11 | 1512x4296 | 116 | 95.4% | 95.4% | 0.0px | 100% | 0/27 | 0.6 | Montserrat (not installed), Clash Display (not installed), Inter, Zen Dots (not installed) |
| 2:17554 MacBook Pro 14" - 4 | 3406x2212 | 55 | 100% | 100% | 0.0px | 100% | 0/1 | 0.61 | Inter |

Frames with 1 node are empty placeholder frames in the source file.
