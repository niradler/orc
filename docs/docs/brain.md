# Brain

Brain saves lessons from reviewed tasks so you can bring a finding into a later task and check the original evidence. Each project on your ORC installation has its own lessons. Automatic learning starts off.

## Try it with two tasks

1. Open a task that required review and moved from **Review** to **Done**. Choose **Save to Brain** and enter a title and a finding. For example, “Check schema compatibility before releasing the migration.” Save the lesson and check the source.
2. Open a different task in the same project. Expand **Ask Brain** and search for `schema compatibility`. Results show the finding, source task and revision. Search uses local keywords. If there is no evidence, try a distinctive term from the finding.
3. Choose **Add to task**. The comment keeps the citation. Use **View cited lesson** to check it later. ORC verifies the revision again. If the source changes, review it again before relying on the lesson.

::: details See a manual save and a phone search
![Save a lesson after review](/screens/task-lesson-desktop-light.png)
![Find evidence and attach it to another task](/screens/brain-recall-phone.png)
:::

## Enable automatic learning

Edit the project, open **Brain** and choose **Enable**. Before submitting a task for required review, put exactly one line like this in its description.

```text
Lesson: Check schema compatibility before releasing the migration.
```

When a required review moves to Done, ORC records a fingerprint of the title and description. Enabling also checks marked reviews with a recorded fingerprint from while learning was off. Older reviews without a fingerprint need a manual save or fresh review. Only the title, marked finding and source details go into the lesson. Use **Check now** to process a batch of up to 20. **Pause** keeps the queue and existing lessons.

![Brain activity in project settings](/screens/brain-settings-desktop.png)

Repeated findings are deduplicated. Different findings under the same title can require review. Check the source tasks, reconcile the findings, and review the corrected task again. Missing review records, changed tasks and superseded citations can make evidence unavailable. Check destination access before retrying failed saves.

## Privacy and limits

Brain does not mine conversations, synchronize with peers or update agent skills. Saved lessons are available to readers of this project, including agents with project access. Keep private details and credentials out of titles and findings. Checks for registered secrets and common credential patterns cannot catch everything.

The default destination has no scheduled digest. Brain search and indexing run locally and skip configured embedding providers. A lesson that you share with a model as context is subject to that provider's data handling rules. Protect access to the installation and its backups.
