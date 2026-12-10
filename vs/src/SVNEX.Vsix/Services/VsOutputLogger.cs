using System;
using Community.VisualStudio.Toolkit;
using Microsoft.VisualStudio.Shell;
using SVNEX.Core.Svn;

namespace SVNEX.Vsix.Services
{
    public sealed class VsOutputLogger : ILogger
    {
        private readonly object _gate = new();
        private OutputWindowPane? _pane;

        public void AppendLine(string value)
        {
            if (string.IsNullOrEmpty(value))
            {
                return;
            }

            ThreadHelper.JoinableTaskFactory.RunAsync(async () =>
            {
                await ThreadHelper.JoinableTaskFactory.SwitchToMainThreadAsync();
                var pane = await EnsurePaneAsync();
                if (pane != null)
                {
                    await pane.WriteLineAsync($"[{DateTime.Now:HH:mm:ss}] {value}");
                }
            }).FireAndForget();
        }

        public async System.Threading.Tasks.Task ShowAsync()
        {
            await ThreadHelper.JoinableTaskFactory.SwitchToMainThreadAsync();
            var pane = await EnsurePaneAsync();
            if (pane != null)
            {
                await pane.ActivateAsync();
            }
        }

        private async System.Threading.Tasks.Task<OutputWindowPane?> EnsurePaneAsync()
        {
            await ThreadHelper.JoinableTaskFactory.SwitchToMainThreadAsync();
            if (_pane != null)
            {
                return _pane;
            }

            var created = await VS.Windows.CreateOutputWindowPaneAsync("SVNEX");
            lock (_gate)
            {
                _pane ??= created;
            }
            return _pane;
        }
    }
}
