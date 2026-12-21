# End-to-End Testing Procedure (Standing Definition — Joe, 2026-12-20)

This is the binding definition of "test end-to-end" for this project and any
application Joseph asks to have tested end-to-end. It is not advisory.

## Definition

An end-to-end test is complete only when:

1. **Every function, change, button, and setting** in scope works as a human
   would use it — real taps/clicks, real flows, not script shortcuts.
2. **Every type of human user and every type of account** exercises the flows
   that account type can reach. A flow is untested if only one account type
   tried it. At minimum for this app:
   - Client-owner accounts AND non-owner accounts (the Cal OAuth
     "pending client" gate was missed precisely because only the owner path
     was ever tested — owner flows succeed while a client is pending, so the
     owner path alone proves nothing about other users).
   - Web (PWA) AND native app (Android WebView) where both exist.
   - Logged-in, logged-out, fresh-install, and upgrade-from-previous paths.
3. **Authorization/permission boundaries are tested from both sides** — the
   account that SHOULD succeed and a different account type that SHOULD be
   blocked, verified blocked.

## Scope exception (scoped updates)

When the change is an update that does not touch a section of the app and
cannot break it, that section is NOT re-tested. Test only:

- The code/files that changed, and
- Every section the change touches or could plausibly affect.

If there is doubt whether a distant section could be affected, it counts as
"could be affected" and gets tested.

## Recording results

- Each tested flow gets a PASS/FAIL with evidence (screenshot or read-back).
- An untested flow is reported as UNTESTED — never folded into "works."
- 100% claims require every flow above covered and the final human tap
  (Joseph's phone) done.
