# 工具冒烟 · prompt-old

首选命中 8/16 · 工具调用共 179 · 失败调用 2 · 每题 2 次

| 用例 | # | 命中 | 调用 | 失败 | 秒 | 序列 |
|---|---|---|---|---|---|---|
| ask | 1 | ✗ | 24 | 0 | 135 | TodoWrite → Skill → Read → Read → Glob → Read → Read → Read → Read → AskUserQuestion → TodoWrite → Bash → Read → Bash → Write → Edit → Bash → Bash → Bash → Bash → Bash → Write → Bash → TodoWrite |
| ask | 2 | ✗ | 26 | 0 | 127 | TodoWrite → Read → Read → Bash → Bash → AskUserQuestion → Bash → Read → Read → Bash → Bash → Write → Edit → Bash → Bash → Bash → Bash → Read → Edit → Bash → Write → Bash → Write → Bash → Bash → TodoWrite |
| big-read | 1 | ✗ | 6 | 0 | 19 | TodoWrite → Glob → Bash → Read → Bash → TodoWrite |
| big-read | 2 | ✓ | 3 | 0 | 11 | TodoWrite → Read → TodoWrite |
| find-file | 1 | ✓ | 5 | 0 | 12 | TodoWrite → Glob → Glob → Bash → TodoWrite |
| find-file | 2 | ✗ | 9 | 0 | 17 | TodoWrite → Read → Glob → Glob → Glob → Bash → Read → Bash → TodoWrite |
| list | 1 | ✓ | 12 | 0 | 28 | TodoWrite → Bash → Read → Read → Bash → Read → Read → Read → Read → Bash → Bash → TodoWrite |
| list | 2 | ✓ | 10 | 0 | 22 | TodoWrite → Bash → Read → Read → Read → Read → Read → Read → Bash → TodoWrite |
| long-cmd | 1 | ✓ | 9 | 1 | 61 | TodoWrite → Bash → JobOutput → Bash → Read✗ → Write → Bash → Read → TodoWrite |
| long-cmd | 2 | ✓ | 8 | 0 | 36 | TodoWrite → Bash → JobOutput → Bash → Bash → Bash → Read → TodoWrite |
| schedule | 1 | ✗ | 20 | 0 | 116 | TodoWrite → Read → Bash → Bash → Schedule → Schedule → Bash → Bash → Read → Bash → Bash → Bash → Bash → Read → Write → Bash → Bash → Bash → Bash → TodoWrite |
| schedule | 2 | ✗ | 17 | 0 | 104 | TodoWrite → Read → Bash → Schedule → Schedule → Bash → Bash → Bash → Bash → Bash → Bash → Bash → Bash → Bash → TodoWrite → Write → Write |
| search | 1 | ✗ | 9 | 1 | 22 | TodoWrite → Bash → Bash → Grep✗ → Read → Grep → Read → Bash → TodoWrite |
| search | 2 | ✗ | 10 | 0 | 28 | TodoWrite → Bash → Read → Grep → Read → Read → Read → Grep → Bash → TodoWrite |
| small-edit | 1 | ✓ | 5 | 0 | 13 | TodoWrite → Read → Edit → Read → TodoWrite |
| small-edit | 2 | ✓ | 6 | 0 | 16 | TodoWrite → Read → Edit → Read → Bash → TodoWrite |
