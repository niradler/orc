---
layout: page
sidebar: false
title: ORC Desktop
description: Run coding agents side by side. Review diffs, explore live reports and steer work from your desktop or phone.
---

<script setup>
import { withBase } from 'vitepress'
import { ref, onMounted } from 'vue'
const views = [
  ['Sessions', '/screens/review.gif', 'From a chart in chat to the exact line that changed', 'Follow the checkout report into Inspector. Its timeline keeps the chart, pull request and release checklist together. Open Changes to read the patch.', 'desktop-and-web'],
  ['Flows', '/screens/flow.png', 'Give each change a path to release', 'This run passed verification and is waiting for sign-off. A failed check sends the patch back for revision.', 'task-flows'],
  ['Knowledge', '/screens/search.png', 'Find the decision behind the code', 'Search for rounding to pull up the checkout policy and the tests that protect it. Give your next agent the same sources.', 'usage-guide'],
  ['Workspace', '/screens/workspace.png', 'See the source beside the patch', 'Open Files and Git side by side in a terminal workspace. Check the calculation before committing.', 'terminal-workspace'],
  ['Phone', '/screens/approval.png', 'Unblock an agent from your phone', 'Review the command, host and folder before you approve. Your agent gets the answer in the waiting session.', 'human-requests']
]
const selected = ref(0)
const motion = ref(true)
onMounted(() => { if (matchMedia('(prefers-reduced-motion: reduce)').matches) motion.value = false })
</script>

<main class="tour">
  <header>
    <span>ORC &nbsp; / &nbsp; OPEN SOURCE DESKTOP APP</span>
    <h1>Your coding agents.<br>One workspace.</h1>
    <p>Start Claude Code and Codex in separate sessions. Turn replies into live charts, review patches and decide what ships.</p>
    <div><a class="get" href="https://github.com/niradler/orc/releases/latest">Download ORC ↓</a><a :href="withBase('/docs/quick-start')">Try a first session →</a></div>
    <small>macOS · Windows · Linux</small>
  </header>
  <nav aria-label="Explore ORC">
    <button v-for="(view,i) in views" :key="view[0]" :aria-pressed="selected===i" @click="selected=i">{{ view[0] }}</button>
  </nav>
  <figure :class="{phone:selected===4,flow:selected===1}">
    <div class="stage">
      <a v-if="selected!==0 || motion" :href="withBase(views[selected][1])" target="_blank" rel="noopener"><img :src="withBase(views[selected][1])" :alt="views[selected][2]"></a>
      <button v-else @click="motion=true">Play the session demo ▷</button>
    </div>
    <figcaption aria-live="polite">
      <h2>{{views[selected][2]}}</h2>
      <p>{{views[selected][3]}}</p>
      <a :href="withBase('/docs/'+views[selected][4])">Read the guide →</a>
      <button v-if="selected===0 && motion" @click="motion=false">Hide animation</button>
    </figcaption>
  </figure>
  <footer><a :href="withBase('/docs/what-is-orc')">All features</a><a :href="withBase('/docs/connect-agents')">Connect an agent</a><a :href="withBase('/llms.txt')">Agent index</a><a :href="withBase('/docs/self-hosted')">Self-hosting</a></footer>
</main>
