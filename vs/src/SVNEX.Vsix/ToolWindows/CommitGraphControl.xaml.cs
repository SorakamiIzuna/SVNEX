using System.Windows;
using System.Windows.Controls;
using System.Windows.Input;

namespace SVNEX.Vsix.ToolWindows
{
    public partial class CommitGraphControl : UserControl
    {
        public CommitGraphControl(CommitGraphViewModel viewModel)
        {
            DataContext = viewModel;
            InitializeComponent();
            SvnThemeHelper.Attach(this);
        }

        private void OnCommitRowClick(object sender, MouseButtonEventArgs e)
        {
            if (sender is FrameworkElement fe && fe.DataContext is CommitRowVm row && DataContext is CommitGraphViewModel vm)
            {
                vm.ToggleExpandCommand.Execute(row);
            }
        }

        private void OnPathItemClick(object sender, MouseButtonEventArgs e)
        {
            if (sender is FrameworkElement fe && fe.DataContext is CommitPathItemVm item && DataContext is CommitGraphViewModel vm)
            {
                e.Handled = true;
                vm.OpenPathDiffCommand.Execute(item);
            }
        }

        private void OnWorkingChangesClick(object sender, MouseButtonEventArgs e)
        {
            if (DataContext is CommitGraphViewModel vm)
            {
                vm.FocusWorkingCopyCommand.Execute(null);
            }
        }
    }
}
