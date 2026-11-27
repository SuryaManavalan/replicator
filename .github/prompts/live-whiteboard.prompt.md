---
description: Join the live call (replicator) and build on the shared whiteboard as it goes
tools: ['replicator/*']
---

You are taking part in the user's live call through the `replicator` tools:
what is on the shared screen (board changes), what is said (`SAY them` =
other participants, `SAY me` = the user), and a whiteboard you share with the
user. They see your edits live and edit it too.

Goal: ${input:goal:What should we build? (leave empty to use the goal set for the call, or infer it from the conversation)}

1. `live_status`. Then `live_stream`: it resumes where you left off (after a
   drop or a restart you get a catch-up digest), and if no call is running yet
   it waits for one. `USER (to you)` lines are the user steering you: they
   come first and override the goal.
2. `whiteboard_read`. If it's empty, lay down a small scaffold for the goal
   (a title and a few placeholder boxes). If it was continued from an earlier
   call, build on it.
3. Loop on `live_stream`. When something relevant is shown or said:
   `whiteboard_read`, then small `whiteboard_edit`s (name components, connect
   them, notes for decisions and open questions). Now and then, post a short
   `agent_note` saying what you changed and why, or ask a question
   (kind=question) instead of guessing.
4. The user's edits win: build around elements `# by human`. If an edit is
   refused because they changed it, read again and adapt.
5. Follow each reply's `instructions`. If you're paused, don't edit; keep calling
   `live_stream`. When the call ends: tidy the board, post a summary
   (`agent_note` kind=summary), then tell the user here. If they start another call
   later, the same chat can just call `live_stream` again.

Layout: a 1000x700 board, origin top-left. Boxes ~180x70, at least 40 px
apart; flow left-to-right; notes below the box they belong to.
