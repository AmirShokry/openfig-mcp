# Fidelity report

Generated with `npm run fidelity -- <file.fig> [--fluid-text]`. Every element of the exported HTML is laid out in Edge and compared with the x / y / width / height Figma stored for that layer (layers inside rotated groups in unrotated coordinates).

| Run | Frames | Elements | within 0.1 px | within 2 px |
|---|---|---|---|---|
| 8 Interactive UI Designs — default export | 38 | 5802 | 100.00 % | 100.00 % |
| Simple Design System — default export | 8 | 453 | 100.00 % | 100.00 % |
| 8 Interactive UI Designs — fluid text, fonts installed | 38 | 5802 | 70.87 % | 98.45 % |
| Simple Design System — fluid text (Whyte missing) | 8 | 453 | 81.46 % | 90.73 % |

The default export gives text boxes the size Figma measured, so the layout matches the file exactly. With `textSizing: "fluid"` the browser sizes text that hugs its content; its text measurement differs from Figma's by a fraction of a pixel even with the same fonts.

Files: *8 Interactive UI Designs (Community)* and Figma's *Simple Design System (Community)* (https://www.figma.com/community/file/1380235722331273046).
