---
title: Projects
sidebar_position: 5
---

A project associates a working directory with its agents and default roles. Use it to keep work aimed at the right repository and to give coding, review and coordination tasks suitable workers.

1. Register the project from the project controls and choose its existing directory.
2. Associate agents with it, using paths on the **daemon host**.
3. Set the agent, backend/model and permission defaults for each role you use.
4. Create a small task and check that its assignee and working directory match the project.

Use **Browse…** beside the working directory when creating or editing a
project to choose a folder on the machine running Timon. In the desktop app on
this computer it opens your system's folder picker; connected to another
machine, or in a web browser, it lists the folders of that machine instead
(**Hidden folders** shows the ones starting with a dot). Cancelling keeps the
current path. You can always type the path directly.

If Timon cannot use the working directory, the project card says why instead of showing "no working directory": **folder not found** (the path does not exist on the computer running Timon), **access denied** with the system error code (on macOS, check System Settings › Privacy & Security for folders such as Documents or Desktop), or **not a folder**. The registered path is shown next to the reason. As the owner you may still save a path that does not exist yet; Timon warns you when you do.

Inspect project configuration from the CLI:

```bash
timon project list
timon project roles PROJECT_SLUG
```

To assign an existing agent to a role:

```bash
timon project set-role PROJECT_SLUG code PROJECT_AGENT
```

To register or edit a project from the terminal, and to see the workspaces (poles) it can belong to:

```bash
timon workspace list
timon project create acme-app --name "Acme" --cwd /srv/acme --workspace "Design Studio"
timon project update acme-app --speech "Customer portal"
```

The directory must already exist on the machine. A workspace you name must exist too; add `--create-workspace` to create it. An empty value (`--speech ""`) clears a field. Renaming a workspace keeps all its projects, however many times you rename it: no workspace reappears under one of its former names.

The project role is the normal default for a task; task-specific overrides are useful for exceptions. A project path is not a container path unless the daemon actually executes inside that container.

## Opening a project's chat

Picking a project in the cockpit's project menu, or clicking anywhere on a project's card on the Projects page (its own buttons and links keep their click), opens the last chat you had with the General for that project. A project with no chat yet opens a blank chat that already knows which project it is for. A chat belongs to a project when the General created the project in it, or when you opened the chat for that project. Older chats are assigned once, from the projects they worked on. "All projects" leaves the chat you are in as it is, and the General creating a project never reloads your chat.

You can write on in an older chat. If the General is idle in another chat, it steps over to the older one and carries on there, in the same thread. If it is still working in another chat (a turn, a helper, a waiting question), nothing is cut: Timon tells you in which chat it is working, and your text stays in the box. Above the box you can then choose **Stop it there and send here**: the other chat is stopped, your message goes out in this one, and you can carry on in the other chat later. You can also open that chat, or close the notice and try again when it is done.

## Docker containers

When a project's directory runs a Docker Compose stack, the project card and the chat's **Docker** widget show its containers, their local address, and **Start**, **Stop**, **Restart** and **Rebuild** buttons, for the whole stack or one container.

**Start** restarts the existing containers as they were created. If they were created on a Docker network that has since been deleted or renamed (moving a reverse proxy from `traefik_network` to `proxy_net`, for instance), Timon recreates them with `docker compose up -d` on the networks of the current Compose file. If that fails too, the error names the missing network: fix the networks declared in the Compose file, then click **Rebuild**.

## Deleting a project

Open the project's edit window and use **Delete** in the danger zone. If the project still has agents, Timon asks what to do with them:

- **Move them to another project**: they keep their names and memory and join the project you pick. An agent that worked in the old project's folder now works in the new project's folder.
- **Detach them**: they stay, with no project.
- **Delete them**: their identity and memory are erased. This cannot be undone.

The project's folder under your Timon home is removed with the project; your own working directory is never touched.

## Git isolation

A coding task's worktree has its own branch and files. The final merge integrates that branch into the chosen base. Check the task's worktree information before editing or integrating: sharing a project does not mean sharing one working directory.

Databases, credentials and services outside the repository remain shared. Coordinate changes to those resources separately from Git changes.

The chat's [Git stack](git.md) shows a project's branches, its commit graph with every worktree, its remotes, its pull requests and the Kanban jobs that land through them.

## Remove projects with the General

Ask the General to remove one or more projects by name or slug. One confirmation card shows the projects and the number of agents going to agent trash. Working folders stay by default, and Timon keeps learned lessons.

To recycle the working folders too, say so in your request. The card shows the paths and sizes before you approve. A project's own Git repository goes with its folder, and the card warns when work is not on a remote. A folder that other Git worktrees still use, or that holds another repository or another registered project, stays. A disconnected drive is reported as unavailable. You can still approve removing the project entries with folders kept.

Timon protects its own project, projects with running work, and projects that contain the main agent. After approval, Timon checks each project again and reports the result separately. If a folder move fails, the project stays listed.
