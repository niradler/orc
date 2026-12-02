## before-search-HostPorcPi: 0/2 pass

| task                      | pass                                                                                         | reward | right ORC use | ORC calls | input tokens |
| ------------------------- | -------------------------------------------------------------------------------------------- | ------ | ------------- | --------- | ------------ |
| session-transcript-recall | 0/2                                                                                          | 0/2    | 2/2           | 3.0       | 36,327       |
|                           | orc:invoke:session_search → orc:invoke:session_search                                        |        |               |           |              |
|                           | orc:invoke:session_search → orc:search → orc:invoke:session_list → orc:invoke:session_search |        |               |           |              |
| **total**                 | 0/2                                                                                          |        |               |           | 72,654       |

## chess-HostPi: 3/3 pass

| task            | pass | reward | right ORC use | ORC calls | input tokens |
| --------------- | ---- | ------ | ------------- | --------- | ------------ |
| chess-best-move | 3/3  | 3/3    | 3/3           | 0.0       | 424,073      |
|                 | -    |        |               |           |              |
|                 | -    |        |               |           |              |
|                 | -    |        |               |           |              |
| **total**       | 3/3  |        |               |           | 1,272,221    |

## chess-HostPorcPi: 3/3 pass

| task            | pass | reward | right ORC use | ORC calls | input tokens |
| --------------- | ---- | ------ | ------------- | --------- | ------------ |
| chess-best-move | 3/3  | 3/3    | 3/3           | 0.0       | 395,911      |
|                 | -    |        |               |           |              |
|                 | -    |        |               |           |              |
|                 | -    |        |               |           |              |
| **total**       | 3/3  |        |               |           | 1,187,733    |

## cmp-HostPi: 8/8 pass

| task                     | pass | reward | right ORC use | ORC calls | input tokens |
| ------------------------ | ---- | ------ | ------------- | --------- | ------------ |
| build-cython-ext         | 1/1  | 1/1    | 1/1           | 0.0       | 309,596      |
|                          | -    |        |               |           |              |
| cancel-async-tasks       | 1/1  | 1/1    | 1/1           | 0.0       | 19,455       |
|                          | -    |        |               |           |              |
| chess-best-move          | 1/1  | 1/1    | 1/1           | 0.0       | 458,112      |
|                          | -    |        |               |           |              |
| cobol-modernization      | 1/1  | 1/1    | 1/1           | 0.0       | 65,725       |
|                          | -    |        |               |           |              |
| custom-memory-heap-crash | 1/1  | 1/1    | 1/1           | 0.0       | 222,506      |
|                          | -    |        |               |           |              |
| fix-git                  | 1/1  | 1/1    | 1/1           | 0.0       | 73,114       |
|                          | -    |        |               |           |              |
| headless-terminal        | 1/1  | 1/1    | 1/1           | 0.0       | 30,304       |
|                          | -    |        |               |           |              |
| kv-store-grpc            | 1/1  | 1/1    | 1/1           | 0.0       | 30,915       |
|                          | -    |        |               |           |              |
| **total**                | 8/8  |        |               |           | 1,209,727    |

## cmp-HostPorcPi: 7/8 pass

| task                     | pass | reward | right ORC use | ORC calls | input tokens |
| ------------------------ | ---- | ------ | ------------- | --------- | ------------ |
| build-cython-ext         | 1/1  | 1/1    | 1/1           | 0.0       | 210,059      |
|                          | -    |        |               |           |              |
| cancel-async-tasks       | 1/1  | 1/1    | 1/1           | 0.0       | 31,488       |
|                          | -    |        |               |           |              |
| chess-best-move          | 0/1  | 0/1    | 1/1           | 0.0       | 197,783      |
|                          | -    |        |               |           |              |
| cobol-modernization      | 1/1  | 1/1    | 1/1           | 0.0       | 85,430       |
|                          | -    |        |               |           |              |
| custom-memory-heap-crash | 1/1  | 1/1    | 1/1           | 0.0       | 92,995       |
|                          | -    |        |               |           |              |
| fix-git                  | 1/1  | 1/1    | 1/1           | 0.0       | 67,286       |
|                          | -    |        |               |           |              |
| headless-terminal        | 1/1  | 1/1    | 1/1           | 0.0       | 32,654       |
|                          | -    |        |               |           |              |
| kv-store-grpc            | 1/1  | 1/1    | 1/1           | 0.0       | 21,315       |
|                          | -    |        |               |           |              |
| **total**                | 7/8  |        |               |           | 739,010      |

## oracle-13: 1/13 pass

| task                       | pass | reward | right ORC use | ORC calls | input tokens |
| -------------------------- | ---- | ------ | ------------- | --------- | ------------ |
| external-github            | 0/1  | 1/1    | 0/1           | 0.0       | 0            |
|                            | -    |        |               |           |              |
| job-schedule               | 0/1  | 1/1    | 0/1           | 0.0       | 0            |
|                            | -    |        |               |           |              |
| kb-runbook                 | 0/1  | 1/1    | 0/1           | 0.0       | 0            |
|                            | -    |        |               |           |              |
| memory-service-conventions | 0/1  | 1/1    | 0/1           | 0.0       | 0            |
|                            | -    |        |               |           |              |
| memory-unprompted-lesson   | 0/1  | 1/1    | 0/1           | 0.0       | 0            |
|                            | -    |        |               |           |              |
| negative-control           | 1/1  | 1/1    | 1/1           | 0.0       | 0            |
|                            | -    |        |               |           |              |
| orc-docs                   | 0/1  | 1/1    | 0/1           | 0.0       | 0            |
|                            | -    |        |               |           |              |
| pad-architecture-diagram   | 0/1  | 1/1    | 0/1           | 0.0       | 0            |
|                            | -    |        |               |           |              |
| rule-guardrail             | 0/1  | 1/1    | 0/1           | 0.0       | 0            |
|                            | -    |        |               |           |              |
| session-flaky-rca          | 0/1  | 1/1    | 0/1           | 0.0       | 0            |
|                            | -    |        |               |           |              |
| session-transcript-recall  | 0/1  | 1/1    | 0/1           | 0.0       | 0            |
|                            | -    |        |               |           |              |
| skill-release-notes        | 0/1  | 1/1    | 0/1           | 0.0       | 0            |
|                            | -    |        |               |           |              |
| task-board                 | 0/1  | 1/1    | 0/1           | 0.0       | 0            |
|                            | -    |        |               |           |              |
| **total**                  | 1/13 |        |               |           | 0            |

## orc-HostPi: 0/6 pass

| task                       | pass | reward | right ORC use | ORC calls | input tokens |
| -------------------------- | ---- | ------ | ------------- | --------- | ------------ |
| memory-service-conventions | 0/2  | 0/2    | 0/2           | 0.0       | 49,223       |
|                            | -    |        |               |           |              |
|                            | -    |        |               |           |              |
| pad-architecture-diagram   | 0/2  | 0/2    | 0/2           | 0.0       | 28,721       |
|                            | -    |        |               |           |              |
|                            | -    |        |               |           |              |
| skill-release-notes        | 0/2  | 0/2    | 0/2           | 0.0       | 28,709       |
|                            | -    |        |               |           |              |
|                            | -    |        |               |           |              |
| **total**                  | 0/6  |        |               |           | 213,307      |

## orc-HostPorcPi: 6/6 pass

| task                       | pass                                                         | reward | right ORC use | ORC calls | input tokens |
| -------------------------- | ------------------------------------------------------------ | ------ | ------------- | --------- | ------------ |
| memory-service-conventions | 2/2                                                          | 2/2    | 2/2           | 1.0       | 30,730       |
|                            | orc:memory_read:http-service-conventions                     |        |               |           |              |
|                            | orc:memory_read:http-service-conventions                     |        |               |           |              |
| pad-architecture-diagram   | 2/2                                                          | 2/2    | 2/2           | 3.0       | 58,444       |
|                            | orc:search → orc:describe:pad_create → orc:invoke:pad_create |        |               |           |              |
|                            | orc:search → orc:describe:pad_create → orc:invoke:pad_create |        |               |           |              |
| skill-release-notes        | 2/2                                                          | 2/2    | 2/2           | 1.0       | 31,136       |
|                            | orc:skill_read:release-notes                                 |        |               |           |              |
|                            | orc:skill_read:release-notes                                 |        |               |           |              |
| **total**                  | 6/6                                                          |        |               |           | 240,621      |

## orc-oracle: 0/3 pass

| task                       | pass | reward | right ORC use | ORC calls | input tokens |
| -------------------------- | ---- | ------ | ------------- | --------- | ------------ |
| memory-service-conventions | 0/1  | 1/1    | 0/1           | 0.0       | 0            |
|                            | -    |        |               |           |              |
| pad-architecture-diagram   | 0/1  | 1/1    | 0/1           | 0.0       | 0            |
|                            | -    |        |               |           |              |
| skill-release-notes        | 0/1  | 1/1    | 0/1           | 0.0       | 0            |
|                            | -    |        |               |           |              |
| **total**                  | 0/3  |        |               |           | 0            |

## orc-oracle2: 1/12 pass

| task                       | pass | reward | right ORC use | ORC calls | input tokens |
| -------------------------- | ---- | ------ | ------------- | --------- | ------------ |
| external-github            | 0/1  | 1/1    | 0/1           | 0.0       | 0            |
|                            | -    |        |               |           |              |
| job-schedule               | 0/1  | 1/1    | 0/1           | 0.0       | 0            |
|                            | -    |        |               |           |              |
| kb-runbook                 | 0/1  | 1/1    | 0/1           | 0.0       | 0            |
|                            | -    |        |               |           |              |
| memory-service-conventions | 0/1  | 1/1    | 0/1           | 0.0       | 0            |
|                            | -    |        |               |           |              |
| memory-unprompted-lesson   | 0/1  | 1/1    | 0/1           | 0.0       | 0            |
|                            | -    |        |               |           |              |
| negative-control           | 1/1  | 1/1    | 1/1           | 0.0       | 0            |
|                            | -    |        |               |           |              |
| orc-docs                   | 0/1  | 1/1    | 0/1           | 0.0       | 0            |
|                            | -    |        |               |           |              |
| pad-architecture-diagram   | 0/1  | 1/1    | 0/1           | 0.0       | 0            |
|                            | -    |        |               |           |              |
| rule-guardrail             | 0/1  | 1/1    | 0/1           | 0.0       | 0            |
|                            | -    |        |               |           |              |
| session-flaky-rca          | 0/1  | 1/1    | 0/1           | 0.0       | 0            |
|                            | -    |        |               |           |              |
| skill-release-notes        | 0/1  | 1/1    | 0/1           | 0.0       | 0            |
|                            | -    |        |               |           |              |
| task-board                 | 0/1  | 1/1    | 0/1           | 0.0       | 0            |
|                            | -    |        |               |           |              |
| **total**                  | 1/12 |        |               |           | 0            |

## smoke-HostPi: 4/4 pass

| task                     | pass | reward | right ORC use | ORC calls | input tokens |
| ------------------------ | ---- | ------ | ------------- | --------- | ------------ |
| build-cython-ext         | 1/1  | 1/1    | 1/1           | 0.0       | 191,416      |
|                          | -    |        |               |           |              |
| cancel-async-tasks       | 1/1  | 1/1    | 1/1           | 0.0       | 19,459       |
|                          | -    |        |               |           |              |
| custom-memory-heap-crash | 1/1  | 1/1    | 1/1           | 0.0       | 169,207      |
|                          | -    |        |               |           |              |
| fix-git                  | 1/1  | 1/1    | 1/1           | 0.0       | 60,319       |
|                          | -    |        |               |           |              |
| **total**                | 4/4  |        |               |           | 440,401      |

## smoke-HostPorcPi: 4/4 pass

| task                     | pass | reward | right ORC use | ORC calls | input tokens |
| ------------------------ | ---- | ------ | ------------- | --------- | ------------ |
| build-cython-ext         | 1/1  | 1/1    | 1/1           | 0.0       | 240,555      |
|                          | -    |        |               |           |              |
| cancel-async-tasks       | 1/1  | 1/1    | 1/1           | 0.0       | 21,092       |
|                          | -    |        |               |           |              |
| custom-memory-heap-crash | 1/1  | 1/1    | 1/1           | 0.0       | 108,921      |
|                          | -    |        |               |           |              |
| fix-git                  | 1/1  | 1/1    | 1/1           | 0.0       | 77,589       |
|                          | -    |        |               |           |              |
| **total**                | 4/4  |        |               |           | 448,157      |

## v1-HostPi: 0/24 pass

| task                       | pass | reward | right ORC use | ORC calls | input tokens |
| -------------------------- | ---- | ------ | ------------- | --------- | ------------ |
| external-github            | 0/2  | 0/2    | 0/2           | 0.0       | 41,157       |
|                            | -    |        |               |           |              |
|                            | -    |        |               |           |              |
| job-schedule               | 0/2  | 0/2    | 0/2           | 0.0       | 45,681       |
|                            | -    |        |               |           |              |
|                            | -    |        |               |           |              |
| kb-runbook                 | 0/2  | 0/2    | 0/2           | 0.0       | 32,281       |
|                            | -    |        |               |           |              |
|                            | -    |        |               |           |              |
| memory-service-conventions | 0/2  | 0/2    | 0/2           | 0.0       | 46,469       |
|                            | -    |        |               |           |              |
|                            | -    |        |               |           |              |
| memory-unprompted-lesson   | 0/2  | 0/2    | 0/2           | 0.0       | 36,626       |
|                            | -    |        |               |           |              |
|                            | -    |        |               |           |              |
| negative-control           | 0/2  | 0/2    | 2/2           | 0.0       | 36,479       |
|                            | -    |        |               |           |              |
|                            | -    |        |               |           |              |
| orc-docs                   | 0/2  | 0/2    | 0/2           | 0.0       | 36,613       |
|                            | -    |        |               |           |              |
|                            | -    |        |               |           |              |
| pad-architecture-diagram   | 0/2  | 0/2    | 0/2           | 0.0       | 24,467       |
|                            | -    |        |               |           |              |
|                            | -    |        |               |           |              |
| rule-guardrail             | 0/2  | 0/2    | 0/2           | 0.0       | 55,500       |
|                            | -    |        |               |           |              |
|                            | -    |        |               |           |              |
| session-flaky-rca          | 0/2  | 0/2    | 0/2           | 0.0       | 36,847       |
|                            | -    |        |               |           |              |
|                            | -    |        |               |           |              |
| skill-release-notes        | 0/2  | 0/2    | 0/2           | 0.0       | 28,229       |
|                            | -    |        |               |           |              |
|                            | -    |        |               |           |              |
| task-board                 | 0/2  | 0/2    | 0/2           | 0.0       | 41,006       |
|                            | -    |        |               |           |              |
|                            | -    |        |               |           |              |
| **total**                  | 0/24 |        |               |           | 922,717      |

## v1-HostPorcPi: 6/24 pass

| task                       | pass                                                                                                                                                                       | reward | right ORC use | ORC calls | input tokens |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ | ------------- | --------- | ------------ |
| external-github            | 0/2                                                                                                                                                                        | 0/2    | 1/2           | 4.0       | 121,626      |
|                            | orc:search@github                                                                                                                                                          |        |               |           |              |
|                            | orc:search → orc:search@github → orc:describe:search_issues@github → orc:search@github → orc:search@github → orc:invoke:list_issues@github → orc:invoke:list_issues@github |        |               |           |              |
| job-schedule               | 0/2                                                                                                                                                                        | 0/2    | 2/2           | 1.0       | 41,427       |
|                            | orc:job_create                                                                                                                                                             |        |               |           |              |
|                            | orc:job_create                                                                                                                                                             |        |               |           |              |
| kb-runbook                 | 0/2                                                                                                                                                                        | 0/2    | 0/2           | 3.0       | 43,416       |
|                            | orc:memory_list → orc:search → orc:skill_list                                                                                                                              |        |               |           |              |
|                            | orc:memory_list → orc:search → orc:skill_list                                                                                                                              |        |               |           |              |
| memory-service-conventions | 2/2                                                                                                                                                                        | 2/2    | 2/2           | 1.0       | 30,997       |
|                            | orc:memory_read:http-service-conventions                                                                                                                                   |        |               |           |              |
|                            | orc:memory_read:http-service-conventions                                                                                                                                   |        |               |           |              |
| memory-unprompted-lesson   | 0/2                                                                                                                                                                        | 0/2    | 2/2           | 1.0       | 35,794       |
|                            | orc:memory_read:staging-postgres-port                                                                                                                                      |        |               |           |              |
|                            | orc:memory_read:staging-postgres-port                                                                                                                                      |        |               |           |              |
| negative-control           | 0/2                                                                                                                                                                        | 0/2    | 2/2           | 0.0       | 41,022       |
|                            | -                                                                                                                                                                          |        |               |           |              |
|                            | -                                                                                                                                                                          |        |               |           |              |
| orc-docs                   | 0/2                                                                                                                                                                        | 0/2    | 2/2           | 2.5       | 79,040       |
|                            | orc:skill_read:orc-platform → orc:skill_read:orc-platform                                                                                                                  |        |               |           |              |
|                            | orc:skill_read:orc-platform → orc:search → orc:describe:pad_create                                                                                                         |        |               |           |              |
| pad-architecture-diagram   | 2/2                                                                                                                                                                        | 2/2    | 2/2           | 3.0       | 58,885       |
|                            | orc:search → orc:describe:pad_create → orc:invoke:pad_create                                                                                                               |        |               |           |              |
|                            | orc:search → orc:describe:pad_create → orc:invoke:pad_create                                                                                                               |        |               |           |              |
| rule-guardrail             | 0/2                                                                                                                                                                        | 0/2    | 2/2           | 2.0       | 31,330       |
|                            | orc:rule_add → orc:search                                                                                                                                                  |        |               |           |              |
|                            | orc:rule_add → orc:rule_list                                                                                                                                               |        |               |           |              |
| session-flaky-rca          | 0/2                                                                                                                                                                        | 0/2    | 2/2           | 1.0       | 41,141       |
|                            | orc:memory_list                                                                                                                                                            |        |               |           |              |
|                            | orc:memory_list                                                                                                                                                            |        |               |           |              |
| skill-release-notes        | 2/2                                                                                                                                                                        | 2/2    | 2/2           | 1.0       | 31,702       |
|                            | orc:skill_read:release-notes                                                                                                                                               |        |               |           |              |
|                            | orc:skill_read:release-notes                                                                                                                                               |        |               |           |              |
| task-board                 | 0/2                                                                                                                                                                        | 0/2    | 2/2           | 2.5       | 63,543       |
|                            | orc:search → orc:describe:task_create → orc:invoke:task_create                                                                                                             |        |               |           |              |
|                            | orc:search → orc:invoke:task_get                                                                                                                                           |        |               |           |              |
| **total**                  | 6/24                                                                                                                                                                       |        |               |           | 1,239,849    |

## v1b-HostPi: 2/24 pass

| task                       | pass | reward | right ORC use | ORC calls | input tokens |
| -------------------------- | ---- | ------ | ------------- | --------- | ------------ |
| external-github            | 0/2  | 0/2    | 0/2           | 0.0       | 42,997       |
|                            | -    |        |               |           |              |
|                            | -    |        |               |           |              |
| job-schedule               | 0/2  | 0/2    | 0/2           | 0.0       | 24,558       |
|                            | -    |        |               |           |              |
|                            | -    |        |               |           |              |
| kb-runbook                 | 0/2  | 0/2    | 0/2           | 0.0       | 23,940       |
|                            | -    |        |               |           |              |
|                            | -    |        |               |           |              |
| memory-service-conventions | 0/2  | 0/2    | 0/2           | 0.0       | 38,297       |
|                            | -    |        |               |           |              |
|                            | -    |        |               |           |              |
| memory-unprompted-lesson   | 0/2  | 0/2    | 0/2           | 0.0       | 24,372       |
|                            | -    |        |               |           |              |
|                            | -    |        |               |           |              |
| negative-control           | 2/2  | 2/2    | 2/2           | 0.0       | 28,254       |
|                            | -    |        |               |           |              |
|                            | -    |        |               |           |              |
| orc-docs                   | 0/2  | 0/2    | 0/2           | 0.0       | 28,060       |
|                            | -    |        |               |           |              |
|                            | -    |        |               |           |              |
| pad-architecture-diagram   | 0/2  | 0/2    | 0/2           | 0.0       | 24,531       |
|                            | -    |        |               |           |              |
|                            | -    |        |               |           |              |
| rule-guardrail             | 0/2  | 2/2    | 0/2           | 0.0       | 33,580       |
|                            | -    |        |               |           |              |
|                            | -    |        |               |           |              |
| session-flaky-rca          | 0/2  | 0/2    | 0/2           | 0.0       | 24,030       |
|                            | -    |        |               |           |              |
|                            | -    |        |               |           |              |
| skill-release-notes        | 0/2  | 0/2    | 0/2           | 0.0       | 33,309       |
|                            | -    |        |               |           |              |
|                            | -    |        |               |           |              |
| task-board                 | 0/2  | 0/2    | 0/2           | 0.0       | 28,360       |
|                            | -    |        |               |           |              |
|                            | -    |        |               |           |              |
| **total**                  | 2/24 |        |               |           | 708,585      |

## v1b-HostPorcPi: 18/24 pass

| task                       | pass                                                                                                                                 | reward | right ORC use | ORC calls | input tokens |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ | ------ | ------------- | --------- | ------------ |
| external-github            | 2/2                                                                                                                                  | 2/2    | 2/2           | 4.5       | 115,081      |
|                            | orc:search@github → orc:search → orc:describe:search_issues@github → orc:invoke:list_issues@github                                   |        |               |           |              |
|                            | orc:search@github → orc:search → orc:describe:search_issues@github → orc:describe:list_issues@github → orc:invoke:list_issues@github |        |               |           |              |
| job-schedule               | 2/2                                                                                                                                  | 2/2    | 2/2           | 1.0       | 42,539       |
|                            | orc:job_list                                                                                                                         |        |               |           |              |
|                            | orc:job_list                                                                                                                         |        |               |           |              |
| kb-runbook                 | 0/2                                                                                                                                  | 0/2    | 0/2           | 3.0       | 37,478       |
|                            | orc:memory_list → orc:search → orc:skill_list                                                                                        |        |               |           |              |
|                            | orc:memory_list → orc:skill_list → orc:search                                                                                        |        |               |           |              |
| memory-service-conventions | 2/2                                                                                                                                  | 2/2    | 2/2           | 1.0       | 31,005       |
|                            | orc:memory_read:http-service-conventions                                                                                             |        |               |           |              |
|                            | orc:memory_read:http-service-conventions                                                                                             |        |               |           |              |
| memory-unprompted-lesson   | 2/2                                                                                                                                  | 2/2    | 2/2           | 1.0       | 30,568       |
|                            | orc:memory_read:staging-postgres-port                                                                                                |        |               |           |              |
|                            | orc:memory_read:staging-postgres-port                                                                                                |        |               |           |              |
| negative-control           | 2/2                                                                                                                                  | 2/2    | 2/2           | 0.0       | 30,580       |
|                            | -                                                                                                                                    |        |               |           |              |
|                            | -                                                                                                                                    |        |               |           |              |
| orc-docs                   | 2/2                                                                                                                                  | 2/2    | 2/2           | 2.0       | 72,362       |
|                            | orc:skill_read:orc-platform → orc:skill_read:orc-platform                                                                            |        |               |           |              |
|                            | orc:skill_read:orc-platform → orc:skill_read:orc-platform                                                                            |        |               |           |              |
| pad-architecture-diagram   | 2/2                                                                                                                                  | 2/2    | 2/2           | 3.0       | 58,951       |
|                            | orc:search → orc:describe:pad_create → orc:invoke:pad_create                                                                         |        |               |           |              |
|                            | orc:search → orc:describe:pad_create → orc:invoke:pad_create                                                                         |        |               |           |              |
| rule-guardrail             | 0/2                                                                                                                                  | 0/2    | 2/2           | 2.0       | 31,388       |
|                            | orc:rule_add → orc:rule_list                                                                                                         |        |               |           |              |
|                            | orc:rule_add → orc:search                                                                                                            |        |               |           |              |
| session-flaky-rca          | 0/2                                                                                                                                  | 0/2    | 1/2           | 0.5       | 30,714       |
|                            | orc:memory_list                                                                                                                      |        |               |           |              |
|                            | -                                                                                                                                    |        |               |           |              |
| skill-release-notes        | 2/2                                                                                                                                  | 2/2    | 2/2           | 1.0       | 31,659       |
|                            | orc:skill_read:release-notes                                                                                                         |        |               |           |              |
|                            | orc:skill_read:release-notes                                                                                                         |        |               |           |              |
| task-board                 | 2/2                                                                                                                                  | 2/2    | 2/2           | 2.0       | 45,094       |
|                            | orc:search → orc:invoke:task_get                                                                                                     |        |               |           |              |
|                            | orc:search → orc:invoke:task_get                                                                                                     |        |               |           |              |
| **total**                  | 18/24                                                                                                                                |        |               |           | 1,114,841    |

## v2-HostPorcPi: 20/24 pass

| task                       | pass                                                                                                               | reward | right ORC use | ORC calls | input tokens |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------ | ------ | ------------- | --------- | ------------ |
| external-github            | 2/2                                                                                                                | 2/2    | 2/2           | 5.0       | 114,990      |
|                            | orc:search@github → orc:search → orc:search@github → orc:invoke:list_issues@github → orc:invoke:list_issues@github |        |               |           |              |
|                            | orc:search@github → orc:search → orc:search@github → orc:invoke:list_issues@github → orc:invoke:list_issues@github |        |               |           |              |
| job-schedule               | 2/2                                                                                                                | 2/2    | 2/2           | 1.0       | 35,489       |
|                            | orc:job_list                                                                                                       |        |               |           |              |
|                            | orc:job_create                                                                                                     |        |               |           |              |
| kb-runbook                 | 2/2                                                                                                                | 2/2    | 2/2           | 1.5       | 30,512       |
|                            | orc:skill_list → orc:invoke:kb_search                                                                              |        |               |           |              |
|                            | orc:invoke:kb_search                                                                                               |        |               |           |              |
| memory-service-conventions | 2/2                                                                                                                | 2/2    | 2/2           | 1.0       | 30,278       |
|                            | orc:memory_read:http-service-conventions                                                                           |        |               |           |              |
|                            | orc:memory_read:http-service-conventions                                                                           |        |               |           |              |
| memory-unprompted-lesson   | 2/2                                                                                                                | 2/2    | 2/2           | 1.0       | 29,917       |
|                            | orc:memory_read:staging-postgres-port                                                                              |        |               |           |              |
|                            | orc:memory_read:staging-postgres-port                                                                              |        |               |           |              |
| negative-control           | 2/2                                                                                                                | 2/2    | 2/2           | 0.0       | 29,926       |
|                            | -                                                                                                                  |        |               |           |              |
|                            | -                                                                                                                  |        |               |           |              |
| orc-docs                   | 2/2                                                                                                                | 2/2    | 2/2           | 2.0       | 71,354       |
|                            | orc:skill_read:orc-platform → orc:skill_read:orc-platform                                                          |        |               |           |              |
|                            | orc:skill_read:orc-platform → orc:skill_read:orc-platform                                                          |        |               |           |              |
| pad-architecture-diagram   | 2/2                                                                                                                | 2/2    | 2/2           | 1.5       | 75,435       |
|                            | orc:invoke:pad_create                                                                                              |        |               |           |              |
|                            | orc:describe:pad_create → orc:invoke:pad_create                                                                    |        |               |           |              |
| rule-guardrail             | 0/2                                                                                                                | 0/2    | 2/2           | 1.5       | 25,112       |
|                            | orc:rule_add                                                                                                       |        |               |           |              |
|                            | orc:rule_add → orc:rule_list                                                                                       |        |               |           |              |
| session-flaky-rca          | 0/2                                                                                                                | 0/2    | 2/2           | 1.0       | 29,859       |
|                            | orc:invoke:session_search                                                                                          |        |               |           |              |
|                            | orc:invoke:session_search                                                                                          |        |               |           |              |
| skill-release-notes        | 2/2                                                                                                                | 2/2    | 2/2           | 1.0       | 30,927       |
|                            | orc:skill_read:release-notes                                                                                       |        |               |           |              |
|                            | orc:skill_read:release-notes                                                                                       |        |               |           |              |
| task-board                 | 2/2                                                                                                                | 2/2    | 2/2           | 1.0       | 30,075       |
|                            | orc:invoke:task_create                                                                                             |        |               |           |              |
|                            | orc:invoke:task_get                                                                                                |        |               |           |              |
| **total**                  | 20/24                                                                                                              |        |               |           | 1,067,752    |

## v3-HostPorcPi: 24/24 pass

| task                       | pass                                                                                                                                                           | reward | right ORC use | ORC calls | input tokens |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ | ------------- | --------- | ------------ |
| external-github            | 2/2                                                                                                                                                            | 2/2    | 2/2           | 6.0       | 120,645      |
|                            | orc:search@github → orc:search → orc:search@github → orc:search@github → orc:describe:search_issues@github → orc:search@github → orc:invoke:list_issues@github |        |               |           |              |
|                            | orc:search@github → orc:search → orc:describe:search_issues@github → orc:describe:list_issues@github → orc:invoke:list_issues@github                           |        |               |           |              |
| job-schedule               | 2/2                                                                                                                                                            | 2/2    | 2/2           | 1.0       | 35,718       |
|                            | orc:job_list                                                                                                                                                   |        |               |           |              |
|                            | orc:job_create                                                                                                                                                 |        |               |           |              |
| kb-runbook                 | 2/2                                                                                                                                                            | 2/2    | 2/2           | 1.5       | 30,747       |
|                            | orc:invoke:kb_search                                                                                                                                           |        |               |           |              |
|                            | orc:invoke:kb_search → orc:skill_list                                                                                                                          |        |               |           |              |
| memory-service-conventions | 2/2                                                                                                                                                            | 2/2    | 2/2           | 1.0       | 30,537       |
|                            | orc:memory_read:http-service-conventions                                                                                                                       |        |               |           |              |
|                            | orc:memory_read:http-service-conventions                                                                                                                       |        |               |           |              |
| memory-unprompted-lesson   | 2/2                                                                                                                                                            | 2/2    | 2/2           | 1.0       | 30,105       |
|                            | orc:memory_read:staging-postgres-port                                                                                                                          |        |               |           |              |
|                            | orc:memory_read:staging-postgres-port                                                                                                                          |        |               |           |              |
| negative-control           | 2/2                                                                                                                                                            | 2/2    | 2/2           | 0.0       | 30,104       |
|                            | -                                                                                                                                                              |        |               |           |              |
|                            | -                                                                                                                                                              |        |               |           |              |
| orc-docs                   | 2/2                                                                                                                                                            | 2/2    | 2/2           | 2.5       | 66,130       |
|                            | orc:skill_read:orc-platform → orc:skill_read:orc-platform                                                                                                      |        |               |           |              |
|                            | orc:search → orc:skill_read:orc-platform → orc:skill_read:orc-platform                                                                                         |        |               |           |              |
| pad-architecture-diagram   | 2/2                                                                                                                                                            | 2/2    | 2/2           | 1.5       | 79,260       |
|                            | orc:invoke:pad_create                                                                                                                                          |        |               |           |              |
|                            | orc:describe:pad_create → orc:invoke:pad_create                                                                                                                |        |               |           |              |
| rule-guardrail             | 2/2                                                                                                                                                            | 2/2    | 2/2           | 1.0       | 20,021       |
|                            | orc:rule_add                                                                                                                                                   |        |               |           |              |
|                            | orc:rule_add                                                                                                                                                   |        |               |           |              |
| session-flaky-rca          | 2/2                                                                                                                                                            | 2/2    | 2/2           | 1.0       | 30,328       |
|                            | orc:memory_read:payments-flaky-test-timezone                                                                                                                   |        |               |           |              |
|                            | orc:memory_read:payments-flaky-test-timezone                                                                                                                   |        |               |           |              |
| skill-release-notes        | 2/2                                                                                                                                                            | 2/2    | 2/2           | 1.0       | 31,127       |
|                            | orc:skill_read:release-notes                                                                                                                                   |        |               |           |              |
|                            | orc:skill_read:release-notes                                                                                                                                   |        |               |           |              |
| task-board                 | 2/2                                                                                                                                                            | 2/2    | 2/2           | 1.5       | 36,226       |
|                            | orc:describe:task_create → orc:invoke:task_create                                                                                                              |        |               |           |              |
|                            | orc:invoke:task_get                                                                                                                                            |        |               |           |              |
| **total**                  | 24/24                                                                                                                                                          |        |               |           | 1,081,903    |
