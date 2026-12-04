agent-loop.js derives from @deepseek-ai/dsh-agent-loop 0.2.2-rc.5. The
adjacent upstream MIT LICENSE applies. continuation.patch contains the complete
difference and can be applied to the upstream agent-loop.js using git apply.

The context-manager/continue waterfall permits a same-turn text continuation.
The prefix step keeps the retained assistant text last, deferring regenerated
runtime, skill and time reminders. Ordinary steps use the upstream lifecycle.

Source repository https://github.com/deepseek-ai/deepseek-harness
Package packages/core/agent-loop
