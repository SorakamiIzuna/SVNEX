using System;
using System.Collections.Generic;
using System.Linq;
using SVNEX.Core.Scm;
using SVNEX.Core.Security;

namespace SVNEX.Core.Ai
{
    public sealed class CommitMessageHistory
    {
        private readonly int _maxItems;
        private List<string> _items;

        public CommitMessageHistory(IEnumerable<string>? initialItems = null, int maxItems = 20)
        {
            _maxItems = Math.Max(1, maxItems);
            _items = new List<string>();
            if (initialItems != null)
            {
                var list = initialItems.ToList();
                for (var i = list.Count - 1; i >= 0; i--)
                {
                    Add(list[i]);
                }
            }
        }

        public bool Add(string? rawMessage)
        {
            var trimmed = rawMessage?.Trim();
            if (string.IsNullOrEmpty(trimmed))
            {
                return false;
            }

            _items = new[] { trimmed! }
                .Concat(_items.Where(item => !string.Equals(item, trimmed, StringComparison.Ordinal)))
                .Take(_maxItems)
                .ToList();
            return true;
        }

        public IReadOnlyList<string> GetAll() => _items.ToArray();

        public void Clear() => _items.Clear();
    }

    public sealed class CommitHistoryStore
    {
        private const string HistoryStateKeyPrefix = "svnex.commitHistory:";
        private readonly IKeyValueStore _state;

        public CommitHistoryStore(IKeyValueStore state)
        {
            _state = state ?? throw new ArgumentNullException(nameof(state));
        }

        private static string KeyFor(string wcRoot)
            => HistoryStateKeyPrefix + RepositoryModel.NormalizePathKey(wcRoot);

        public IReadOnlyList<string> GetMessages(string wcRoot)
            => _state.Get(KeyFor(wcRoot), Array.Empty<string>());

        public void RecordMessage(string wcRoot, string message)
        {
            var history = new CommitMessageHistory(GetMessages(wcRoot));
            if (history.Add(message))
            {
                _state.Set(KeyFor(wcRoot), history.GetAll().ToArray());
            }
        }

        public void ClearMessages(string wcRoot)
            => _state.Set(KeyFor(wcRoot), Array.Empty<string>());
    }
}
