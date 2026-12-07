---
layout: page
title: research
permalink: /research/
description: Research projects in interdiction games, bilevel optimization, and integer programming.
nav: true
nav_order: 1
---

<div class="card" style="padding: 1.25rem; margin: 1rem 0 1.5rem; border: 1px solid var(--global-divider-color)">
  <h3 style="margin-top: 0; font-size: 1.25rem">General Integer Network Interdiction</h3>
  <div class="project-body">
    <div class="project-media">
      <iframe src="{{ '/assets/html/gni_animation.html' | relative_url }}?theme=light&embed" title="Animation: general integer network interdiction" loading="lazy" style="width: 100%; aspect-ratio: 16/9; border: 0; border-radius: 8px"></iframe>
    </div>
    <p><em>Interdiction games · Bilevel optimization · Integer programming</em></p>
    <p>An interdictor with a limited budget attacks the arcs of a network to make the operator's minimum-cost flow as expensive as possible, and the operator then reroutes flow around the damage. I study the Generalized Network Interdiction Min-Cost Flow Problem, in which interdiction decisions are general integers rather than simple on/off choices, and develop algorithms that find optimal solutions on sparse graphs. My approach uses presolve techniques and valid inequalities to speed up the solver, and k-shortest paths to anticipate how the interdictor will act.</p>
    <p style="margin-bottom: 0">Presented at the INFORMS Annual Meeting 2025, Atlanta, GA.</p>
  </div>
</div>

<div class="card" style="padding: 1.25rem; margin: 1rem 0 1.5rem; border: 1px solid var(--global-divider-color)">
  <h3 style="margin-top: 0; font-size: 1.25rem">Dynamic Network Flow with Expiring Interdiction</h3>
  <div class="project-body">
    <div class="project-media">
      <iframe src="{{ '/assets/html/dei_animation.html' | relative_url }}?theme=light&embed" title="Animation: dynamic network flow with expiring interdiction" loading="lazy" style="width: 100%; aspect-ratio: 16/9; border: 0; border-radius: 8px"></iframe>
    </div>
    <p><em>Interdiction games · Dynamic network flows · Time-expanded networks</em></p>
    <p>Network interdiction usually assumes that an attack destroys capacity for good. In practice, many disruptions are temporary: electronic jamming, temporary checkpoints, or cyber-defense patches. We introduce the Dynamic Minimum Cost Flow Problem with Expiring Interdiction (DMCF-EI). A scheduler sends goods through a network over time, paying for travel, waiting, and arriving after a soft deadline. An interdictor with a limited budget blocks roads, but each block lasts only a fixed number of periods before the road reopens, so the interdictor must choose both <em>which</em> roads to block and <em>when</em>.</p>
    <p style="margin-bottom: 0">I develop exact algorithms for this max-min game, including a dual-based single-level reformulation, dynamic discretization discovery on a coarse time network that is refined only where needed, constraint generation, and branch-and-cut. Each method reports lower and upper bounds on the optimal value, so a solution is proven optimal when the two bounds meet.</p>
  </div>
</div>

<div class="card" style="padding: 1.25rem; margin: 1rem 0 1.5rem; border: 1px solid var(--global-divider-color)">
  <h3 style="margin-top: 0; font-size: 1.25rem">Coordinating Trucks and Service Operators</h3>
  <div style="display: flex; flex-wrap: wrap; align-items: center; gap: 1.5rem">
    <div style="flex: 2 1 380px; min-width: 0">
      <iframe src="{{ '/assets/html/satp_animation.html' | relative_url }}?theme=light&embed" title="Animation: coordinating trucks and service operators" loading="lazy" style="width: 100%; aspect-ratio: 16/9; border: 0; border-radius: 8px"></iframe>
    </div>
    <div style="flex: 1 1 220px">
      <p style="margin-bottom: 0">Trucks carry service operators to work areas, drop them off, and pick them up when the job is done. I build integer programs that route trucks and operators together to finish all work as early as possible, then a second model re-times the plan so that vehicles never come closer than a safety distance.</p>
    </div>
  </div>
</div>
