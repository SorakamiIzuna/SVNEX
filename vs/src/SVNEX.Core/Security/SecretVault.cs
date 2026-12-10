using System;
using System.Collections.Generic;
using System.IO;
using System.Runtime.Serialization;
using System.Runtime.Serialization.Json;
using System.Security.Cryptography;
using System.Text;

namespace SVNEX.Core.Security
{
    public interface ISecretStore
    {
        string? Get(string key);
        void Set(string key, string value);
        void Delete(string key);
    }

    public interface IKeyValueStore
    {
        T Get<T>(string key, T fallback);
        void Set<T>(string key, T value);
    }

    [DataContract]
    internal sealed class StringDictionaryPayload
    {
        [DataMember(Name = "items")]
        public Dictionary<string, string> Items { get; set; } = new(StringComparer.Ordinal);
    }

    /// <summary>
    /// Stores sensitive secrets (Gemini API key, SVN credentials) encrypted per-user
    /// with Windows DPAPI (<see cref="ProtectedData"/>) in <c>%LocalAppData%\SVNEX\secrets.dat</c>.
    /// </summary>
    public sealed class DpapiSecretStore : ISecretStore
    {
        private readonly object _gate = new();
        private readonly string _filePath;

        public DpapiSecretStore(string? filePath = null)
        {
            if (!string.IsNullOrWhiteSpace(filePath))
            {
                _filePath = filePath!;
            }
            else
            {
                var dir = Path.Combine(
                    Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                    "SVNEX");
                _filePath = Path.Combine(dir, "secrets.dat");
            }
        }

        public string? Get(string key)
        {
            lock (_gate)
            {
                var map = LoadMap();
                return map.TryGetValue(key, out var val) ? val : null;
            }
        }

        public void Set(string key, string value)
        {
            lock (_gate)
            {
                var map = LoadMap();
                map[key] = value;
                SaveMap(map);
            }
        }

        public void Delete(string key)
        {
            lock (_gate)
            {
                var map = LoadMap();
                if (map.Remove(key))
                {
                    SaveMap(map);
                }
            }
        }

        private Dictionary<string, string> LoadMap()
        {
            try
            {
                if (!File.Exists(_filePath))
                {
                    return new Dictionary<string, string>(StringComparer.Ordinal);
                }
                var protectedBytes = File.ReadAllBytes(_filePath);
                if (protectedBytes.Length == 0)
                {
                    return new Dictionary<string, string>(StringComparer.Ordinal);
                }
                var plainBytes = ProtectedData.Unprotect(protectedBytes, null, DataProtectionScope.CurrentUser);
                using var ms = new MemoryStream(plainBytes);
                var serializer = new DataContractJsonSerializer(typeof(StringDictionaryPayload));
                var payload = serializer.ReadObject(ms) as StringDictionaryPayload;
                return payload?.Items != null
                    ? new Dictionary<string, string>(payload.Items, StringComparer.Ordinal)
                    : new Dictionary<string, string>(StringComparer.Ordinal);
            }
            catch
            {
                return new Dictionary<string, string>(StringComparer.Ordinal);
            }
        }

        private void SaveMap(Dictionary<string, string> map)
        {
            var dir = Path.GetDirectoryName(_filePath);
            if (!string.IsNullOrEmpty(dir) && !Directory.Exists(dir))
            {
                Directory.CreateDirectory(dir!);
            }

            using var ms = new MemoryStream();
            var serializer = new DataContractJsonSerializer(typeof(StringDictionaryPayload));
            serializer.WriteObject(ms, new StringDictionaryPayload { Items = map });
            var protectedBytes = ProtectedData.Protect(ms.ToArray(), null, DataProtectionScope.CurrentUser);
            File.WriteAllBytes(_filePath, protectedBytes);
        }
    }

    /// <summary>
    /// Simple JSON-backed state persistence for staged paths, linked working copies, and commit history.
    /// </summary>
    public sealed class JsonStateStore : IKeyValueStore
    {
        private readonly object _gate = new();
        private readonly string _filePath;

        public JsonStateStore(string? filePath = null)
        {
            if (!string.IsNullOrWhiteSpace(filePath))
            {
                _filePath = filePath!;
            }
            else
            {
                var dir = Path.Combine(
                    Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                    "SVNEX");
                _filePath = Path.Combine(dir, "state.json");
            }
        }

        public T Get<T>(string key, T fallback)
        {
            lock (_gate)
            {
                var map = LoadMap();
                if (!map.TryGetValue(key, out var rawJson) || string.IsNullOrEmpty(rawJson))
                {
                    return fallback;
                }

                try
                {
                    using var ms = new MemoryStream(Encoding.UTF8.GetBytes(rawJson));
                    var serializer = new DataContractJsonSerializer(typeof(T));
                    var obj = serializer.ReadObject(ms);
                    return obj is T typed ? typed : fallback;
                }
                catch
                {
                    return fallback;
                }
            }
        }

        public void Set<T>(string key, T value)
        {
            lock (_gate)
            {
                var map = LoadMap();
                using var ms = new MemoryStream();
                var serializer = new DataContractJsonSerializer(typeof(T));
                serializer.WriteObject(ms, value);
                map[key] = Encoding.UTF8.GetString(ms.ToArray());
                SaveMap(map);
            }
        }

        private Dictionary<string, string> LoadMap()
        {
            try
            {
                if (!File.Exists(_filePath))
                {
                    return new Dictionary<string, string>(StringComparer.Ordinal);
                }
                var bytes = File.ReadAllBytes(_filePath);
                if (bytes.Length == 0)
                {
                    return new Dictionary<string, string>(StringComparer.Ordinal);
                }
                using var ms = new MemoryStream(bytes);
                var serializer = new DataContractJsonSerializer(typeof(StringDictionaryPayload));
                var payload = serializer.ReadObject(ms) as StringDictionaryPayload;
                return payload?.Items != null
                    ? new Dictionary<string, string>(payload.Items, StringComparer.Ordinal)
                    : new Dictionary<string, string>(StringComparer.Ordinal);
            }
            catch
            {
                return new Dictionary<string, string>(StringComparer.Ordinal);
            }
        }

        private void SaveMap(Dictionary<string, string> map)
        {
            var dir = Path.GetDirectoryName(_filePath);
            if (!string.IsNullOrEmpty(dir) && !Directory.Exists(dir))
            {
                Directory.CreateDirectory(dir!);
            }

            using var ms = new MemoryStream();
            var serializer = new DataContractJsonSerializer(typeof(StringDictionaryPayload));
            serializer.WriteObject(ms, new StringDictionaryPayload { Items = map });
            File.WriteAllBytes(_filePath, ms.ToArray());
        }
    }
}
