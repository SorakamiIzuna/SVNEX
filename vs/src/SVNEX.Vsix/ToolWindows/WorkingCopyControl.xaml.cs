using System;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Input;
using System.Windows.Media;

namespace SVNEX.Vsix.ToolWindows
{
    public partial class WorkingCopyControl : UserControl
    {
        public static WorkingCopyViewModel? CurrentViewModel { get; private set; }

        public WorkingCopyControl(WorkingCopyViewModel viewModel)
        {
            CurrentViewModel = viewModel;
            DataContext = viewModel;
            InitializeComponent();
            SvnThemeHelper.Attach(this);
        }

        private void OnBranchMenuClick(object sender, RoutedEventArgs e) => OpenButtonContextMenu(sender);
        private void OnTortoiseMenuClick(object sender, RoutedEventArgs e) => OpenButtonContextMenu(sender);
        private void OnSettingsMenuClick(object sender, RoutedEventArgs e) => OpenButtonContextMenu(sender);

        private static void OpenButtonContextMenu(object sender)
        {
            if (sender is Button btn && btn.ContextMenu != null)
            {
                btn.ContextMenu.PlacementTarget = btn;
                btn.ContextMenu.IsOpen = true;
            }
        }

        private void OnTreePreviewMouseRightButtonDown(object sender, MouseButtonEventArgs e)
        {
            var dep = e.OriginalSource as DependencyObject;
            while (dep != null && dep is not TreeViewItem)
            {
                dep = VisualTreeHelper.GetParent(dep);
            }
            if (dep is TreeViewItem item)
            {
                item.IsSelected = true;
            }
        }

        private void OnTreeItemExpandedCollapsed(object sender, RoutedEventArgs e)
        {
            if (e.OriginalSource is TreeViewItem tvi &&
                tvi.DataContext is GroupNodeVm group &&
                DataContext is WorkingCopyViewModel vm)
            {
                vm.RecordGroupExpansion(group, tvi.IsExpanded);
            }
        }

        private void OnFileRowMouseDown(object sender, MouseButtonEventArgs e)
        {
            if (e.ChangedButton == MouseButton.Left &&
                e.ClickCount == 2 &&
                sender is FrameworkElement fe &&
                fe.DataContext is FileNodeVm file &&
                DataContext is WorkingCopyViewModel vm)
            {
                e.Handled = true;
                if (file.IsConflict)
                {
                    vm.OpenMergeEditorCommand.Execute(file);
                }
                else if (file.CanOpenDiff)
                {
                    vm.OpenChangesCommand.Execute(file);
                }
                else
                {
                    vm.OpenFileCommand.Execute(file);
                }
            }
        }
    }
}
