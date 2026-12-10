using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Input;
using System.Windows.Media;
using Community.VisualStudio.Toolkit;
using Microsoft.VisualStudio.PlatformUI;
using Microsoft.VisualStudio.Shell;
using SVNEX.Core.Svn;

namespace SVNEX.Vsix.Dialogs
{
    public sealed record PickerChoice<T>(string Title, string? Subtitle, T Value);

    public abstract class SvnThemedDialogWindow : DialogWindow
    {
        protected SvnThemedDialogWindow(string title, double width = 480, double height = double.NaN)
        {
            Title = title;
            Width = width;
            if (!double.IsNaN(height))
            {
                Height = height;
            }
            else
            {
                SizeToContent = SizeToContent.Height;
            }
            WindowStartupLocation = WindowStartupLocation.CenterOwner;
            ResizeMode = ResizeMode.NoResize;
            ShowInTaskbar = false;
            Themes.SetUseVsTheme(this, true);
            SetResourceReference(BackgroundProperty, VsBrushes.WindowKey);
            SetResourceReference(ForegroundProperty, VsBrushes.WindowTextKey);
        }

        protected static TextBlock MakeLabel(string text, bool muted = false)
        {
            var tb = new TextBlock
            {
                Text = text,
                TextWrapping = TextWrapping.Wrap,
                Margin = new Thickness(0, 0, 0, 4)
            };
            tb.SetResourceReference(TextBlock.ForegroundProperty, muted ? VsBrushes.GrayTextKey : VsBrushes.WindowTextKey);
            return tb;
        }

        protected static StackPanel MakeDialogButtons(Window owner, Button okButton, string okText = "OK", string cancelText = "Cancel")
        {
            okButton.Content = okText;
            okButton.MinWidth = 84;
            okButton.Padding = new Thickness(12, 5, 12, 5);
            okButton.IsDefault = true;

            var cancelButton = new Button
            {
                Content = cancelText,
                MinWidth = 84,
                Padding = new Thickness(12, 5, 12, 5),
                Margin = new Thickness(8, 0, 0, 0),
                IsCancel = true
            };

            var panel = new StackPanel
            {
                Orientation = Orientation.Horizontal,
                HorizontalAlignment = HorizontalAlignment.Right,
                Margin = new Thickness(0, 14, 0, 0)
            };
            panel.Children.Add(okButton);
            panel.Children.Add(cancelButton);
            return panel;
        }
    }

    public sealed class SvnTextInputDialog : SvnThemedDialogWindow
    {
        private readonly TextBox? _textBox;
        private readonly PasswordBox? _passwordBox;
        private readonly TextBlock _errorText;
        private readonly Func<string, string?>? _validator;

        public string InputValue { get; private set; } = string.Empty;

        public SvnTextInputDialog(
            string title,
            string prompt,
            string initialValue = "",
            bool isPassword = false,
            Func<string, string?>? validator = null)
            : base(title, 480)
        {
            _validator = validator;

            var root = new StackPanel { Margin = new Thickness(16) };
            root.Children.Add(MakeLabel(prompt));

            if (isPassword)
            {
                _passwordBox = new PasswordBox { Password = initialValue, Padding = new Thickness(6, 4, 6, 4) };
                root.Children.Add(_passwordBox);
            }
            else
            {
                _textBox = new TextBox { Text = initialValue, Padding = new Thickness(6, 4, 6, 4) };
                _textBox.SelectAll();
                root.Children.Add(_textBox);
            }

            _errorText = new TextBlock
            {
                Foreground = Brushes.IndianRed,
                Margin = new Thickness(0, 6, 0, 0),
                Visibility = Visibility.Collapsed,
                TextWrapping = TextWrapping.Wrap
            };
            root.Children.Add(_errorText);

            var okBtn = new Button();
            okBtn.Click += (_, _) => OnOk();
            root.Children.Add(MakeDialogButtons(this, okBtn));

            Content = root;
            Loaded += (_, _) =>
            {
                if (_passwordBox != null) _passwordBox.Focus();
                else _textBox?.Focus();
            };
        }

        private void OnOk()
        {
            var val = _passwordBox != null ? _passwordBox.Password : (_textBox?.Text ?? string.Empty);
            var err = _validator?.Invoke(val);
            if (!string.IsNullOrEmpty(err))
            {
                _errorText.Text = err!;
                _errorText.Visibility = Visibility.Visible;
                return;
            }

            InputValue = val;
            DialogResult = true;
        }
    }

    public sealed class SvnCredentialsDialog : SvnThemedDialogWindow
    {
        private readonly TextBox _usernameBox;
        private readonly PasswordBox _passwordBox;
        private readonly CheckBox _saveCheck;
        private readonly TextBlock _errorText;

        public SvnCredentials? ResultCredentials { get; private set; }

        public SvnCredentialsDialog(string title, string prompt, string defaultUsername = "")
            : base(title, 460)
        {
            var root = new StackPanel { Margin = new Thickness(16) };
            root.Children.Add(MakeLabel(prompt));

            root.Children.Add(MakeLabel("Username", muted: true));
            _usernameBox = new TextBox { Text = defaultUsername, Padding = new Thickness(6, 4, 6, 4), Margin = new Thickness(0, 0, 0, 10) };
            root.Children.Add(_usernameBox);

            root.Children.Add(MakeLabel("Password", muted: true));
            _passwordBox = new PasswordBox { Padding = new Thickness(6, 4, 6, 4), Margin = new Thickness(0, 0, 0, 10) };
            root.Children.Add(_passwordBox);

            _saveCheck = new CheckBox { Content = "Save credentials securely (Windows DPAPI)", IsChecked = true };
            root.Children.Add(_saveCheck);

            _errorText = new TextBlock
            {
                Foreground = Brushes.IndianRed,
                Margin = new Thickness(0, 6, 0, 0),
                Visibility = Visibility.Collapsed
            };
            root.Children.Add(_errorText);

            var okBtn = new Button();
            okBtn.Click += (_, _) =>
            {
                var user = _usernameBox.Text.Trim();
                if (string.IsNullOrEmpty(user))
                {
                    _errorText.Text = "Username is required.";
                    _errorText.Visibility = Visibility.Visible;
                    return;
                }
                ResultCredentials = new SvnCredentials(user, _passwordBox.Password, _saveCheck.IsChecked == true);
                DialogResult = true;
            };
            root.Children.Add(MakeDialogButtons(this, okBtn, "Sign In"));

            Content = root;
            Loaded += (_, _) =>
            {
                if (string.IsNullOrWhiteSpace(defaultUsername)) _usernameBox.Focus();
                else _passwordBox.Focus();
            };
        }
    }

    public sealed class SvnPickerDialog<T> : SvnThemedDialogWindow
    {
        private readonly ListBox _listBox;
        private readonly TextBox? _customBox;
        private readonly IReadOnlyList<PickerChoice<T>> _allItems;
        private readonly TextBox? _filterBox;

        public PickerChoice<T>? SelectedChoice { get; private set; }
        public string? CustomText { get; private set; }

        public SvnPickerDialog(
            string title,
            string prompt,
            IReadOnlyList<PickerChoice<T>> items,
            bool allowFilter = true,
            string? customInputLabel = null,
            string? initialCustomInput = null)
            : base(title, 560, 440)
        {
            _allItems = items;
            ResizeMode = ResizeMode.CanResize;

            var grid = new Grid { Margin = new Thickness(16) };
            grid.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
            grid.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
            grid.RowDefinitions.Add(new RowDefinition { Height = new GridLength(1, GridUnitType.Star) });
            grid.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
            grid.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });

            var header = MakeLabel(prompt);
            Grid.SetRow(header, 0);
            grid.Children.Add(header);

            if (allowFilter)
            {
                _filterBox = new TextBox { Padding = new Thickness(6, 4, 6, 4), Margin = new Thickness(0, 4, 0, 8), ToolTip = "Type to filter..." };
                _filterBox.TextChanged += (_, _) => ApplyFilter(_filterBox.Text);
                Grid.SetRow(_filterBox, 1);
                grid.Children.Add(_filterBox);
            }

            _listBox = new ListBox
            {
                DisplayMemberPath = nameof(PickerChoice<T>.Title),
                BorderThickness = new Thickness(1)
            };
            _listBox.SetResourceReference(Control.BackgroundProperty, VsBrushes.WindowKey);
            _listBox.SetResourceReference(Control.ForegroundProperty, VsBrushes.WindowTextKey);

            var template = new DataTemplate(typeof(PickerChoice<T>));
            var stack = new FrameworkElementFactory(typeof(StackPanel));
            stack.SetValue(FrameworkElement.MarginProperty, new Thickness(4, 4, 4, 4));
            var titleFactory = new FrameworkElementFactory(typeof(TextBlock));
            titleFactory.SetBinding(TextBlock.TextProperty, new System.Windows.Data.Binding(nameof(PickerChoice<T>.Title)));
            titleFactory.SetValue(TextBlock.FontWeightProperty, FontWeights.SemiBold);
            titleFactory.SetResourceReference(TextBlock.ForegroundProperty, VsBrushes.WindowTextKey);
            stack.AppendChild(titleFactory);
            var subFactory = new FrameworkElementFactory(typeof(TextBlock));
            subFactory.SetBinding(TextBlock.TextProperty, new System.Windows.Data.Binding(nameof(PickerChoice<T>.Subtitle)));
            subFactory.SetValue(TextBlock.FontSizeProperty, 11.5);
            subFactory.SetResourceReference(TextBlock.ForegroundProperty, VsBrushes.GrayTextKey);
            subFactory.SetValue(TextBlock.TextTrimmingProperty, TextTrimming.CharacterEllipsis);
            stack.AppendChild(subFactory);
            template.VisualTree = stack;
            _listBox.DisplayMemberPath = null;
            _listBox.ItemTemplate = template;

            _listBox.ItemsSource = items;
            if (items.Count > 0) _listBox.SelectedIndex = 0;
            _listBox.MouseDoubleClick += (_, _) => AcceptSelection();

            Grid.SetRow(_listBox, 2);
            grid.Children.Add(_listBox);

            if (!string.IsNullOrEmpty(customInputLabel))
            {
                var customPanel = new StackPanel { Margin = new Thickness(0, 10, 0, 0) };
                customPanel.Children.Add(MakeLabel(customInputLabel!, muted: true));
                _customBox = new TextBox { Text = initialCustomInput ?? string.Empty, Padding = new Thickness(6, 4, 6, 4) };
                customPanel.Children.Add(_customBox);
                Grid.SetRow(customPanel, 3);
                grid.Children.Add(customPanel);
            }

            var okBtn = new Button();
            okBtn.Click += (_, _) => AcceptSelection();
            var btns = MakeDialogButtons(this, okBtn);
            Grid.SetRow(btns, 4);
            grid.Children.Add(btns);

            Content = grid;
            Loaded += (_, _) =>
            {
                if (_filterBox != null) _filterBox.Focus();
                else _listBox.Focus();
            };
        }

        private void ApplyFilter(string query)
        {
            var q = (query ?? string.Empty).Trim();
            if (string.IsNullOrEmpty(q))
            {
                _listBox.ItemsSource = _allItems;
            }
            else
            {
                _listBox.ItemsSource = _allItems.Where(i =>
                    i.Title.IndexOf(q, StringComparison.OrdinalIgnoreCase) >= 0 ||
                    (i.Subtitle != null && i.Subtitle.IndexOf(q, StringComparison.OrdinalIgnoreCase) >= 0)).ToList();
            }
            if (_listBox.Items.Count > 0)
            {
                _listBox.SelectedIndex = 0;
            }
        }

        private void AcceptSelection()
        {
            var custom = _customBox?.Text.Trim();
            if (_customBox != null && !string.IsNullOrEmpty(custom))
            {
                CustomText = custom;
                DialogResult = true;
                return;
            }

            if (_listBox.SelectedItem is PickerChoice<T> choice)
            {
                SelectedChoice = choice;
                DialogResult = true;
            }
        }
    }

    public sealed class SvnCheckoutDialog : SvnThemedDialogWindow
    {
        private readonly TextBox _urlBox;
        private readonly TextBox _parentDirBox;
        private readonly TextBox _folderNameBox;
        private readonly TextBlock _errorText;

        public string RepositoryUrl { get; private set; } = string.Empty;
        public string TargetDirectory { get; private set; } = string.Empty;

        public SvnCheckoutDialog(string defaultParentDir)
            : base("SVN Checkout", 540)
        {
            var root = new StackPanel { Margin = new Thickness(16) };

            root.Children.Add(MakeLabel("SVN Repository URL"));
            _urlBox = new TextBox { Padding = new Thickness(6, 4, 6, 4), Margin = new Thickness(0, 0, 0, 10) };
            _urlBox.TextChanged += (_, _) =>
            {
                if (_folderNameBox != null && string.IsNullOrWhiteSpace(_folderNameBox.Text))
                {
                    var inferred = GuessFolderName(_urlBox.Text);
                    if (!string.IsNullOrEmpty(inferred)) _folderNameBox.Text = inferred;
                }
            };
            root.Children.Add(_urlBox);

            root.Children.Add(MakeLabel("Parent Directory"));
            var dirRow = new Grid { Margin = new Thickness(0, 0, 0, 10) };
            dirRow.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
            dirRow.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
            _parentDirBox = new TextBox { Text = defaultParentDir, Padding = new Thickness(6, 4, 6, 4) };
            var browseBtn = new Button { Content = "Browse...", Padding = new Thickness(10, 4, 10, 4), Margin = new Thickness(6, 0, 0, 0) };
            browseBtn.Click += (_, _) =>
            {
                using var dlg = new System.Windows.Forms.FolderBrowserDialog
                {
                    Description = "Select Parent Folder for SVN Checkout",
                    SelectedPath = Directory.Exists(_parentDirBox.Text) ? _parentDirBox.Text : Environment.GetFolderPath(Environment.SpecialFolder.UserProfile)
                };
                if (dlg.ShowDialog() == System.Windows.Forms.DialogResult.OK)
                {
                    _parentDirBox.Text = dlg.SelectedPath;
                }
            };
            Grid.SetColumn(_parentDirBox, 0);
            Grid.SetColumn(browseBtn, 1);
            dirRow.Children.Add(_parentDirBox);
            dirRow.Children.Add(browseBtn);
            root.Children.Add(dirRow);

            root.Children.Add(MakeLabel("Working Copy Folder Name"));
            _folderNameBox = new TextBox { Padding = new Thickness(6, 4, 6, 4) };
            root.Children.Add(_folderNameBox);

            _errorText = new TextBlock { Foreground = Brushes.IndianRed, Margin = new Thickness(0, 6, 0, 0), Visibility = Visibility.Collapsed };
            root.Children.Add(_errorText);

            var okBtn = new Button();
            okBtn.Click += (_, _) =>
            {
                var url = _urlBox.Text.Trim();
                var parent = _parentDirBox.Text.Trim();
                var name = _folderNameBox.Text.Trim();
                if (string.IsNullOrEmpty(url) || string.IsNullOrEmpty(parent) || string.IsNullOrEmpty(name))
                {
                    _errorText.Text = "Repository URL, parent directory, and folder name are all required.";
                    _errorText.Visibility = Visibility.Visible;
                    return;
                }
                RepositoryUrl = url;
                TargetDirectory = Path.Combine(parent, name);
                DialogResult = true;
            };
            root.Children.Add(MakeDialogButtons(this, okBtn, "Checkout"));

            Content = root;
            Loaded += (_, _) => _urlBox.Focus();
        }

        private static string GuessFolderName(string url)
        {
            var trimmed = (url ?? string.Empty).Trim().TrimEnd('/');
            var slash = trimmed.LastIndexOf('/');
            return slash >= 0 ? trimmed.Substring(slash + 1) : string.Empty;
        }
    }

    public sealed class SvnCreateBranchOrTagDialog : SvnThemedDialogWindow
    {
        private readonly RadioButton _branchRadio;
        private readonly TextBox _nameBox;
        private readonly TextBox _msgBox;
        private readonly TextBlock _errorText;

        public bool IsTag => _branchRadio.IsChecked != true;
        public string BranchOrTagName { get; private set; } = string.Empty;
        public string CommitMessage { get; private set; } = string.Empty;

        public SvnCreateBranchOrTagDialog(string currentBranch)
            : base("Create Branch / Tag", 500)
        {
            var root = new StackPanel { Margin = new Thickness(16) };

            var kindPanel = new StackPanel { Orientation = Orientation.Horizontal, Margin = new Thickness(0, 0, 0, 10) };
            _branchRadio = new RadioButton { Content = "Branch (branches/<name>)", IsChecked = true, Margin = new Thickness(0, 0, 16, 0) };
            var tagRadio = new RadioButton { Content = "Tag (tags/<name>)" };
            kindPanel.Children.Add(_branchRadio);
            kindPanel.Children.Add(tagRadio);
            root.Children.Add(kindPanel);

            root.Children.Add(MakeLabel($"Name (from {currentBranch})"));
            _nameBox = new TextBox { Padding = new Thickness(6, 4, 6, 4), Margin = new Thickness(0, 0, 0, 10) };
            root.Children.Add(_nameBox);

            root.Children.Add(MakeLabel("Commit Message"));
            _msgBox = new TextBox { Padding = new Thickness(6, 4, 6, 4) };
            root.Children.Add(_msgBox);

            _errorText = new TextBlock { Foreground = Brushes.IndianRed, Margin = new Thickness(0, 6, 0, 0), Visibility = Visibility.Collapsed };
            root.Children.Add(_errorText);

            var okBtn = new Button();
            okBtn.Click += (_, _) =>
            {
                var name = _nameBox.Text.Trim();
                if (string.IsNullOrEmpty(name))
                {
                    _errorText.Text = "Branch or tag name is required.";
                    _errorText.Visibility = Visibility.Visible;
                    return;
                }
                BranchOrTagName = name;
                var defaultMsg = IsTag ? $"Create tag {name}" : $"Create branch {name}";
                CommitMessage = string.IsNullOrWhiteSpace(_msgBox.Text) ? defaultMsg : _msgBox.Text.Trim();
                DialogResult = true;
            };
            root.Children.Add(MakeDialogButtons(this, okBtn, "Create"));

            Content = root;
            Loaded += (_, _) => _nameBox.Focus();
        }
    }

    public sealed class SvnMergeOptionsDialog : SvnThemedDialogWindow
    {
        private readonly TextBox _revisionBox;
        private readonly CheckBox _dryRunCheck;

        public string RevisionInput { get; private set; } = string.Empty;
        public bool DryRun => _dryRunCheck.IsChecked == true;

        public SvnMergeOptionsDialog(string sourceLabel)
            : base($"Merge from {sourceLabel}", 480)
        {
            var root = new StackPanel { Margin = new Thickness(16) };
            root.Children.Add(MakeLabel("Revisions to merge (e.g. 120, 120,125, 115-120, 114:120, or leave blank for all eligible revisions):"));
            _revisionBox = new TextBox { Padding = new Thickness(6, 4, 6, 4), Margin = new Thickness(0, 0, 0, 10) };
            root.Children.Add(_revisionBox);

            _dryRunCheck = new CheckBox { Content = "Dry run first (preview merge without modifying working copy)", IsChecked = false };
            root.Children.Add(_dryRunCheck);

            var okBtn = new Button();
            okBtn.Click += (_, _) =>
            {
                RevisionInput = _revisionBox.Text.Trim();
                DialogResult = true;
            };
            root.Children.Add(MakeDialogButtons(this, okBtn, "Merge"));

            Content = root;
            Loaded += (_, _) => _revisionBox.Focus();
        }
    }

    public sealed class SvnCommitDetailsDialog : SvnThemedDialogWindow
    {
        public SvnCommitDetailsDialog(SvnLogEntry entry, string relativeFilePath, Action<SvnLogPathChange>? onOpenDiff = null)
            : base($"Revision r{entry.Revision} — {entry.Author}", 620, 440)
        {
            ResizeMode = ResizeMode.CanResize;
            var grid = new Grid { Margin = new Thickness(16) };
            grid.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
            grid.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
            grid.RowDefinitions.Add(new RowDefinition { Height = new GridLength(1, GridUnitType.Star) });
            grid.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });

            var meta = MakeLabel($"r{entry.Revision}  •  {entry.Author}  •  {entry.Date}  •  File: {relativeFilePath}", muted: true);
            Grid.SetRow(meta, 0);
            grid.Children.Add(meta);

            var msgBox = new TextBox
            {
                Text = string.IsNullOrWhiteSpace(entry.Message) ? "(no commit message)" : entry.Message,
                IsReadOnly = true,
                TextWrapping = TextWrapping.Wrap,
                VerticalScrollBarVisibility = ScrollBarVisibility.Auto,
                MaxHeight = 120,
                Margin = new Thickness(0, 4, 0, 10),
                Padding = new Thickness(6)
            };
            Grid.SetRow(msgBox, 1);
            grid.Children.Add(msgBox);

            var pathsList = new ListBox { ItemsSource = entry.Paths.Select(p => $"{p.Action}  {p.Path}").ToList() };
            pathsList.SetResourceReference(Control.BackgroundProperty, VsBrushes.WindowKey);
            pathsList.SetResourceReference(Control.ForegroundProperty, VsBrushes.WindowTextKey);
            pathsList.MouseDoubleClick += (_, _) =>
            {
                if (onOpenDiff != null && pathsList.SelectedIndex >= 0 && pathsList.SelectedIndex < entry.Paths.Count)
                {
                    onOpenDiff(entry.Paths[pathsList.SelectedIndex]);
                }
            };
            Grid.SetRow(pathsList, 2);
            grid.Children.Add(pathsList);

            var closeBtn = new Button { Content = "Close", MinWidth = 84, Padding = new Thickness(12, 5, 12, 5), HorizontalAlignment = HorizontalAlignment.Right, Margin = new Thickness(0, 12, 0, 0), IsDefault = true, IsCancel = true };
            Grid.SetRow(closeBtn, 3);
            grid.Children.Add(closeBtn);

            Content = grid;
        }
    }
}
