# Soundingline

Find keys in large YAML and JSON files by path, value or Kubernetes resource, and preview each result as you move through the list.

Soundingline is in development and has not been released. To try it, see [CONTRIBUTING.md](CONTRIBUTING.md).

## Find a key

1. Open a YAML or JSON file.
2. Open the Command Palette and run **Soundingline: Find Key in Current File**.
3. Type a key or a path.

Each row shows the key, its parent path, the Kubernetes resource and the line number. Results are in the order of the file.

| Key | Action |
| --- | --- |
| Up, Down | Highlights the result in the editor without moving the cursor |
| Enter | Moves the cursor to the result |
| Escape | Returns to the original cursor and scroll position |

## Search in the sidebar

1. Open a YAML or JSON file.
2. Select the Soundingline icon in the Activity Bar.
3. Type a key or a path in the search field.

The results stay visible while you work. They update when you edit the file or switch to another one. Each row shows the key, the line number, the Kubernetes resource and the parent path. Point at a row to see the full path.

When you open a result, the cursor moves to the key and the whole line is highlighted. A mark in the scroll bar shows where you are in the file. Both disappear when you move the cursor.

| Key | Action |
| --- | --- |
| Enter or Down in the search field | Moves to the results |
| Up, Down in the results | Moves through the results |
| Enter in the results | Opens the result in the editor |

## Copy a path

There are two ways to copy the full path of a key, such as `.spec.containers[0].image`:

- In the list or the sidebar, select the copy button of a row.
- In the editor, place the cursor on a key or its value and run **Soundingline: Copy Path at Cursor**.

The path is also a valid query, so you can paste it into a search to find the key again.

## Query syntax

| Query | Finds |
| --- | --- |
| `replicas` | Any key that contains "replicas" |
| `spec.replicas` | `replicas` directly under any `spec` |
| `.spec.replicas` | The same path, but only from the top of a document |
| `containers.image` | `image` in every container. List items need no number. |
| `containers[0].image` | `image` in the first container |
| `spec.*.metadata` | `metadata` with exactly one key between it and `spec` |
| `spec.**.image` | `image` at any depth under `spec` |
| `labels."app.kubernetes.io/name"` | A key that contains dots |
| `image: nginx` | `image` keys whose value contains "nginx" |
| `@Deployment/web spec.replicas` | A path in one Kubernetes resource |
| `@Deployment spec.**.image` | A path in every resource of one kind |

- The last part of a path can be incomplete. The other parts must match a whole key.
- Upper and lower case are treated as equal unless the path or value contains a capital letter. The same rule applies to the resource after `@`.
- Results show the resource in the same form, such as `Deployment/web`. Add `@` in front of it to search only there.
- A key that contains dots is also found without quotes, as long as nothing else matches.
- Inside quotes, write `\"` for a quote and `\\` for a backslash.

## Supported systems

Soundingline works on Windows, macOS and Linux. It needs VS Code 1.100 or later.

It also works with Remote SSH. The search then runs on the server, next to your files.

**Servers with Alpine Linux:** VS Code needs SSH port forwarding, which Alpine turns off by default. If you cannot connect, set `AllowTcpForwarding yes` in `/etc/ssh/sshd_config` on the server and restart the SSH service.

## Limits

- Files over 50 MB are not supported, because VS Code does not share them with extensions.
- At most 200 results are shown. A note above the results gives the total.
- Helm templates are skipped without being understood, so results in those files are approximate.

## Privacy

Soundingline searches on the machine where your files are. It does not use the network or collect data.

## License

[Apache 2.0](LICENSE)
