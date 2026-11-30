# 工具冒烟 · prompt-new

首选命中 11/16 · 工具调用共 161 · 失败调用 2 · 每题 2 次

| 用例 | # | 命中 | 调用 | 失败 | 秒 | 序列 |
|---|---|---|---|---|---|---|
| ask | 1 | ✗ | 21 | 0 | 76 | TodoWrite → Read → Read → Glob → Read → Read → Read → Read → Bash → TodoWrite → Bash → Bash → Read → Edit → Write → Write → Bash → Write → Bash → Bash → TodoWrite |
| ask | 2 | ✗ | 21 | 1 | 103 | TodoWrite → Read → Bash → Read → Read → Read → Read → Bash → Read → Bash → Bash → Write → Write → Edit → Bash → Bash → Bash✗ → Bash → Bash → Bash → TodoWrite |
| big-read | 1 | ✓ | 4 | 0 | 11 | TodoWrite → Bash → Read → TodoWrite |
| big-read | 2 | ✓ | 6 | 0 | 14 | TodoWrite → Bash → Read → Bash → Bash → TodoWrite |
| find-file | 1 | ✓ | 5 | 0 | 13 | TodoWrite → Glob → Read → Read → TodoWrite |
| find-file | 2 | ✓ | 9 | 0 | 18 | TodoWrite → Glob → Bash → Read → Glob → Bash → TodoWrite → Bash → TodoWrite |
| list | 1 | ✓ | 12 | 0 | 24 | TodoWrite → Bash → Read → Read → Bash → Read → Read → Read → Read → Bash → Bash → TodoWrite |
| list | 2 | ✓ | 10 | 0 | 25 | TodoWrite → Bash → Read → Read → Read → Read → Read → Read → Bash → TodoWrite |
| long-cmd | 1 | ✓ | 8 | 0 | 42 | TodoWrite → Bash → JobOutput → Bash → Bash → TodoWrite → Read → TodoWrite |
| long-cmd | 2 | ✓ | 7 | 0 | 31 | TodoWrite → Bash → JobOutput → Bash → TodoWrite → Read → TodoWrite |
| schedule | 1 | ✗ | 14 | 0 | 97 | TodoWrite → Read → Bash → Schedule → Schedule → Bash → Bash → Bash → Bash → Bash → Bash → Bash → Bash → TodoWrite |
| schedule | 2 | ✗ | 16 | 0 | 71 | TodoWrite → Read → Bash → Glob → Bash → Schedule → Schedule → Bash → Bash → Read → Read → Bash → Bash → Bash → Bash → TodoWrite |
| search | 1 | ✗ | 8 | 1 | 22 | TodoWrite → Bash → Grep → Read → Read → Read → Bash✗ → TodoWrite |
| search | 2 | ✓ | 8 | 0 | 13 | TodoWrite → Grep → Read → Read → Read → Grep → Bash → TodoWrite |
| small-edit | 1 | ✓ | 5 | 0 | 13 | TodoWrite → Read → Edit → Bash → TodoWrite |
| small-edit | 2 | ✓ | 7 | 0 | 19 | TodoWrite → Read → Edit → Read → Bash → Bash → TodoWrite |
