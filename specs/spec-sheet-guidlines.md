We are operating an entirely spec-driven development project. All architecture and feature documents reside in the /specs directory and must strictly follow these rules:

1. Naming & Structure:
   - File names must start with a two-digit creation order number (e.g., `00-project-overview.md`, `01-auth-system.md`).
   - Every file (except `00-project-overview.md`) must include YAML frontmatter containing:
     - `description`: A one-sentence summary of the document.
     - `status`: Either `proposed`, `active`, or `superseded`.
     - `replacement`: (If superseded) The name of the superseding document.
   - Missing frontmatter defaults to `proposed`.

2. Mandatory Sections:
   - **Configuration:** Properties and default values used by the code.
   - **Testing:** What unit tests must cover.
   - **Acceptance Criteria:** Testable bullet points defining "done."
   - **Open Questions:** Required for `proposed` status; must be resolved and answered before moving to `active`.

3. Workflow Rules:
   - New features: Human writes spec -> LLM reviews/refines -> LLM writes code.
   - Existing code changes: Human updates/adds superseding spec -> LLM reviews/refines -> LLM adjusts code.
   - Bug fixes: Review spec first; simple fixes may bypass spec changes, larger ones require amendments.
   - The spec must always match the code unless explicitly marked as superseded/deprecated.
