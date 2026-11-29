# Example prompts (Copilot Chat → Agent mode, with the `openfig` MCP server enabled)

**Explore**
- "List the screens in design.fig."
- "Which components and variants does the design use? Show the Button states."
- "What are the design tokens? Map them to a Tailwind theme config."
- "Show me the prototype flow: which screen links to which?"

**Implement a screen**
- "Implement `MacBook Pro 14" - 8` from design.fig as a React + Tailwind page. Use get_frame and render_frame, reuse the exported SVG icons and images."
- "Build https://www.figma.com/design/xyz/App?node-id=1-33529 as an Angular component with SCSS."
- "Implement the iPhone onboarding flow (Section 6) in React Native, including the auto-advancing screens and their transitions."

**Components & states**
- "Create a reusable `<Button>` from the Button component set with all Hierarchy/Size variants and the hover/pressed states from the design."
- "The footer links have hover states in Figma, add them with the same transition timing."

**Check your work**
- "Render the frame and compare it to what you built; list differences in spacing, color and typography and fix them."

**Slash prompt**
- `/mcp.openfig.implement_frame` → asks for the frame and stack, then runs the full workflow.

**Interactivity**
- "What happens when the user clicks the profile avatar on the dashboard? What is shown or hidden, and where does it navigate?"
- "List every modal/overlay in design.fig and what opens and closes them."
- "Implement the hover, focus and disabled states of the Button component exactly as in the design."
