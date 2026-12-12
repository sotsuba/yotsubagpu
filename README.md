<div align="center">

# colab-gpu

**Stop babysitting Google Colab.**

A userscript that keeps trying for the GPU you want, disconnects when your run is done,<br>
and imports notebooks without losing your session.

<img src="docs/toolbar.png" alt="Colab toolbar with the GPU retry, Auto-off and Import buttons next to Connect">

</div>

## Why

I built this because I was tired of the clicking. I'd connect, get a T4 when I'd asked for something else, change the runtime type, and try again. Then I'd forget to disconnect and waste compute units.

So I added three buttons to the Colab toolbar that do it for me.

## Who it's for

People who like working in the Colab website and don't feel at home in a terminal. Everything happens in your notebook tab: no commands to learn, nothing to set up beyond a browser extension.

If you prefer the terminal, use Google's official [Colab CLI](https://github.com/googlecolab/google-colab-cli) instead.

## Features

<table>
<tr>
<td width="40%">

### GPU retry

Pick the GPUs you want and click once. It keeps trying, up to 30 times, and switches the runtime type if Colab gives you the wrong one.

</td>
<td><img src="docs/gpu-retry.png" alt="GPU retry menu with L4 and A100 selected"></td>
</tr>
<tr>
<td>

### Auto-off

Disconnects the runtime after your run finishes. You get a warning first, and moving the mouse in the tab cancels it.

</td>
<td><img src="docs/auto-off.png" alt="Auto-off menu set to 5 minutes"></td>
</tr>
<tr>
<td>

### Import

Appends or replaces cells from a local `.ipynb` while your runtime, GPU and variables stay as they are.

</td>
<td><img src="docs/import.png" alt="Import panel with Replace all cells and Append cells buttons"></td>
</tr>
</table>

> [!WARNING]
> Disconnecting deletes files in `/content`. Auto-off does not detect background work such as `nohup` jobs or Terminal commands.

## Installation

1. Install [Tampermonkey](https://www.tampermonkey.net/).
2. Open [colab-gpu.user.js](https://raw.githubusercontent.com/sotsuba/colab-gpu/main/colab-gpu.user.js) and click **Install**. Updates are automatic.
3. Reload your Colab notebook. The buttons appear to the left of **Connect**.

## Notifications

Get notified when a GPU is ready, a run finishes or fails, or Colab needs your attention. Choose where in the Tampermonkey menu:

- **Discord:** choose **Set Discord webhook** and paste your webhook URL.
- **Desktop:** on by default until you set a webhook. Use **Toggle desktop notifications** to turn it on or off, with or without Discord.

## Development

```sh
node --test tests/colab-gpu.test.js
```

## License

[MIT](LICENSE)
