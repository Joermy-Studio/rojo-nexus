--!nonstrict
-- Rojo Nexus Studio plugin: connects this Studio to the local Rojo Nexus desktop app
-- (http://localhost:<port>), applies authorized script changes as the Studio writer and
-- reports Studio-side script changes back. It never talks to the internet directly.
local RunService = game:GetService("RunService")
local HttpService = game:GetService("HttpService")

local Http = require(script.Http)
local Tree = require(script.Tree)
local Apply = require(script.Apply)

local PLUGIN_VERSION = "0.1.0"
local plugin: Plugin = plugin
local DEFAULT_PORT = 38766

local isPlay = RunService:IsRunning()

local state = {
	connected = false,
	connecting = false,
	paused = false,
	status = "Disconnected",
	detail = "",
	role = "none",
	generation = 0,
	roots = {} :: { any },
	projectName = "",
	appliedRevision = 0,
	headRevision = 0,
	pending = 0,
	conflicts = 0,
	lastError = "",
	epoch = 0, -- incremented on every disconnect so old callbacks stop
}

local port = tonumber(plugin:GetSetting("nexus_port")) or DEFAULT_PORT
local client = Http.new(port)
local stored = plugin:GetSetting("nexus_credentials")
if type(stored) == "table" and stored.session and stored.token then
	client.session = stored.session
	client.token = stored.token
end

local lastKnown: { [Instance]: string } = setmetatable({}, { __mode = "k" }) :: any
local suppress: { [Instance]: string } = setmetatable({}, { __mode = "k" }) :: any
local connections: { RBXScriptConnection } = {}
local scriptConns: { [Instance]: RBXScriptConnection } = setmetatable({}, { __mode = "k" }) :: any
local pendingChange: { [Instance]: boolean } = {}
local inventoryDirty = false
local manifestDirty = true

---------------------------------------------------------------- UI
local refreshUi: () -> () = function() end

local function setStatus(s: string, detail: string?)
	state.status = s
	state.detail = detail or ""
	refreshUi()
end

local widget: DockWidgetPluginGui? = nil
local toolbarButton: PluginToolbarButton? = nil

if not isPlay then
	local toolbar = plugin:CreateToolbar("Rojo Nexus")
	toolbarButton = toolbar:CreateButton("Nexus", "Rojo Nexus live sync", "rbxassetid://4458901886")
	local info = DockWidgetPluginGuiInfo.new(Enum.InitialDockState.Right, false, false, 320, 380, 260, 260)
	widget = plugin:CreateDockWidgetPluginGui("RojoNexusWidget", info)
	local w = widget :: DockWidgetPluginGui
	w.Title = "Rojo Nexus"
	table.insert(connections, (toolbarButton :: PluginToolbarButton).Click:Connect(function()
		w.Enabled = not w.Enabled
	end))

	local frame = Instance.new("Frame")
	frame.Size = UDim2.fromScale(1, 1)
	frame.BackgroundColor3 = Color3.fromRGB(30, 31, 36)
	frame.BorderSizePixel = 0
	frame.Parent = w
	local layout = Instance.new("UIListLayout")
	layout.Padding = UDim.new(0, 6)
	layout.SortOrder = Enum.SortOrder.LayoutOrder
	layout.Parent = frame
	local pad = Instance.new("UIPadding")
	pad.PaddingLeft = UDim.new(0, 10)
	pad.PaddingRight = UDim.new(0, 10)
	pad.PaddingTop = UDim.new(0, 10)
	pad.Parent = frame

	local function label(order: number, size: number, bold: boolean?): TextLabel
		local l = Instance.new("TextLabel")
		l.LayoutOrder = order
		l.Size = UDim2.new(1, 0, 0, size)
		l.BackgroundTransparency = 1
		l.TextColor3 = Color3.fromRGB(220, 222, 228)
		l.TextXAlignment = Enum.TextXAlignment.Left
		l.TextYAlignment = Enum.TextYAlignment.Top
		l.TextWrapped = true
		l.Font = if bold then Enum.Font.GothamBold else Enum.Font.Gotham
		l.TextSize = if bold then 15 else 13
		l.Text = ""
		l.Parent = frame
		return l
	end
	local function button(order: number, text: string, onClick: () -> ()): TextButton
		local b = Instance.new("TextButton")
		b.LayoutOrder = order
		b.Size = UDim2.new(1, 0, 0, 28)
		b.BackgroundColor3 = Color3.fromRGB(56, 92, 200)
		b.TextColor3 = Color3.new(1, 1, 1)
		b.Font = Enum.Font.GothamMedium
		b.TextSize = 13
		b.Text = text
		b.AutoButtonColor = true
		local c = Instance.new("UICorner")
		c.CornerRadius = UDim.new(0, 6)
		c.Parent = b
		b.Parent = frame
		table.insert(connections, b.Activated:Connect(onClick))
		return b
	end

	local title = label(1, 22, true)
	local statusL = label(5, 36)
	local placeL = label(6, 34)
	local roleL = label(7, 34)
	local revL = label(8, 34)
	local errL = label(9, 48)
	errL.TextColor3 = Color3.fromRGB(240, 120, 110)
	local connectB: TextButton
	local pauseB: TextButton

	local connectFn: () -> ()
	local disconnectFn: () -> ()
	local checkFn: () -> ()

	connectB = button(2, "Connect", function()
		if state.connected or state.connecting then
			disconnectFn()
		else
			task.spawn(connectFn)
		end
	end)
	pauseB = button(3, "Pause sync", function()
		state.paused = not state.paused
		if state.connected then
			task.spawn(function()
				client:request("POST", "/plugin/command", { action = if state.paused then "pause" else "resume" })
			end)
		end
		refreshUi()
	end)
	button(4, "Consistency check", function()
		task.spawn(checkFn)
	end)

	refreshUi = function()
		title.Text = "Rojo Nexus " .. PLUGIN_VERSION .. (if state.projectName ~= "" then "  ·  " .. state.projectName else "")
		statusL.Text = "Status: " .. state.status .. (if state.detail ~= "" then "\n" .. state.detail else "")
		placeL.Text = string.format("Place: %s\nPlaceId %d · GameId %d", game.Name, game.PlaceId, game.GameId)
		roleL.Text = "Role: " .. state.role .. (if state.paused then "  (paused)" else "") .. string.format("\nWriter lease generation %d", state.generation)
		revL.Text = string.format("Studio revision %d / host %d\nPending %d · Conflicts %d", state.appliedRevision, state.headRevision, state.pending, state.conflicts)
		errL.Text = state.lastError
		connectB.Text = if state.connected or state.connecting then "Disconnect" else "Connect"
		pauseB.Text = if state.paused then "Resume sync" else "Pause sync"
	end

	-- forward declarations are filled below
	local api = {}
	connectFn = function()
		api.connect()
	end
	disconnectFn = function()
		api.disconnect()
	end
	checkFn = function()
		api.check()
	end
	_G.__RojoNexusApi = nil
	state.api = api
end

---------------------------------------------------------------- core
local function helloBody()
	return { placeId = game.PlaceId, gameId = game.GameId, placeName = game.Name, mode = if isPlay then "playtest" else "edit" }
end

local function applyStatus(st: any)
	if type(st) ~= "table" then
		return
	end
	state.roots = st.roots or state.roots
	state.projectName = st.projectName or state.projectName
	state.appliedRevision = st.appliedRevision or state.appliedRevision
	state.headRevision = st.headRevision or state.headRevision
	state.pending = st.pendingCommands or 0
	state.conflicts = if type(st.conflicts) == "table" then #st.conflicts else 0
	state.role = st.role or state.role
	local s = st.state
	local map = {
		writer = "Connected · Studio writer",
		observer = "Connected · observer (another Studio writes)",
		writer_unavailable = "Connected · waiting for writer lease",
		wrong_place = "Wrong place: writes stopped",
		needs_link = "Confirm this place in the Rojo Nexus app",
		needs_overlap_confirm = "Confirm in the app that Rojo/Script Sync is off",
		playtest_paused = "Playtest running · writes paused",
		initial_review = "Review the initial Studio sync in the app",
		paused = "Paused",
	}
	setStatus(map[s] or tostring(s))
	state.lastError = st.lastError or ""
	refreshUi()
end

local function sendInventory(epoch: number)
	local items = Tree.inventory(state.roots, lastKnown)
	local ok, code, body = client:request("POST", "/plugin/inventory", { items = items })
	if epoch ~= state.epoch then
		return
	end
	if not ok then
		state.lastError = "inventory failed: " .. tostring(code) .. " " .. tostring(if type(body) == "table" then body.error else body)
		refreshUi()
	end
end

local function trackScript(inst: Instance)
	if scriptConns[inst] or not Tree.SCRIPT_CLASSES[inst.ClassName] or not Tree.isSyncable(inst, state.roots) then
		return
	end
	scriptConns[inst] = inst:GetPropertyChangedSignal("Source"):Connect(function()
		local src = (inst :: any).Source
		if suppress[inst] ~= nil and suppress[inst] == src then
			suppress[inst] = nil
			return
		end
		if lastKnown[inst] == src then
			return
		end
		pendingChange[inst] = true
	end)
end

local function inMappedRoot(inst: Instance): boolean
	local p = Tree.pathOf(inst)
	for _, r in state.roots do
		local rp = r.instancePath
		if #p >= #rp then
			local match = true
			for i = 1, #rp do
				if rp[i] ~= p[i] then
					match = false
					break
				end
			end
			if match then
				return true
			end
		end
	end
	return false
end

local watchConns: { RBXScriptConnection } = {}
local function watchRoots()
	for _, c in watchConns do
		c:Disconnect()
	end
	table.clear(watchConns)
	for inst, c in scriptConns do
		c:Disconnect()
		scriptConns[inst] = nil
	end
	local seenRoot: { [Instance]: boolean } = {}
	for _, r in state.roots do
		local root = Tree.resolve(r.instancePath)
		-- watch the parent too, so renames/creation of the root itself are noticed
		local holder = if root then root else nil
		if holder and not seenRoot[holder] then
			seenRoot[holder] = true
			if Tree.SCRIPT_CLASSES[holder.ClassName] then
				trackScript(holder)
			end
			for _, d in holder:GetDescendants() do
				trackScript(d)
			end
			table.insert(watchConns, holder.DescendantAdded:Connect(function(d)
				trackScript(d)
				inventoryDirty = true
			end))
			table.insert(watchConns, holder.DescendantRemoving:Connect(function(d)
				if Tree.SCRIPT_CLASSES[d.ClassName] or d.ClassName == "Folder" then
					inventoryDirty = true
				end
			end))
		end
	end
	-- renames anywhere under mapped roots
	table.insert(watchConns, game.DescendantAdded:Connect(function(d)
		manifestDirty = true
		if inMappedRoot(d) then
			inventoryDirty = true
		end
	end))
	table.insert(watchConns, game.DescendantRemoving:Connect(function()
		manifestDirty = true
	end))
end

local pluginUnloaded = false -- set in plugin.Unloading; ends the auto-connect loop
local connect: () -> () -- assigned below; used by the loops for automatic re-pairing

local function disconnect(reason: string?)
	state.epoch += 1
	state.connected = false
	state.connecting = false
	state.role = "none"
	for _, c in watchConns do
		c:Disconnect()
	end
	table.clear(watchConns)
	for inst, c in scriptConns do
		c:Disconnect()
		scriptConns[inst] = nil
	end
	setStatus("Disconnected", reason)
end

local function pair(epoch: number): boolean
	setStatus("Pairing", "Approve this Studio in the Rojo Nexus desktop app")
	local ok, code, body = client:request("POST", "/plugin/pair", {
		placeId = game.PlaceId, gameId = game.GameId, placeName = game.Name,
		studioSessionId = HttpService:GenerateGUID(false), pluginVersion = PLUGIN_VERSION, mode = "edit",
	})
	if not ok or type(body) ~= "table" or not body.pairId then
		setStatus("Desktop app not reachable", "Start Rojo Nexus and open a project. (" .. tostring(code) .. ")")
		return false
	end
	local pairId = body.pairId
	for _ = 1, 150 do
		if epoch ~= state.epoch then
			return false
		end
		task.wait(1)
		local ok2, _, st = client:request("GET", "/plugin/pair/" .. pairId)
		if ok2 and type(st) == "table" and st.status == "approved" then
			client.session = st.sessionId
			client.token = st.token
			plugin:SetSetting("nexus_credentials", { session = st.sessionId, token = st.token })
			return true
		elseif ok2 and type(st) == "table" and st.status == "unknown" then
			setStatus("Pairing denied or expired")
			return false
		end
	end
	setStatus("Pairing timed out")
	return false
end

local function hello(): (boolean, number, any)
	return client:request("POST", "/plugin/hello", helloBody())
end

local function pollLoop(epoch: number)
	while epoch == state.epoch and state.connected do
		local ok, code, body = client:request("GET", "/plugin/poll")
		if epoch ~= state.epoch then
			return
		end
		if not ok then
			if code == 401 then
				-- pairing unknown to the app (e.g. reinstalled): pair again automatically
				plugin:SetSetting("nexus_credentials", nil)
				client.session = nil
				client.token = nil
				disconnect("Pairing expired: requesting a new one…")
				task.delay(1, connect)
				return
			end
			setStatus("Connection lost, retrying", tostring(code))
			task.wait(3)
		elseif type(body) == "table" then
			state.role = body.role or state.role
			state.generation = body.generation or state.generation
			if body.needInventory then
				sendInventory(epoch)
			end
			local cmds = body.commands
			if type(cmds) == "table" and #cmds > 0 and not state.paused and not isPlay then
				-- fencing: only apply commands of the current writer generation
				local valid = {}
				local stale = {}
				for _, c in cmds do
					if c.generation == state.generation and state.role == "writer" then
						table.insert(valid, c)
					else
						table.insert(stale, { cmdId = c.cmdId, ok = false, error = "stale writer generation" })
					end
				end
				local results = Apply.batch(valid, lastKnown, suppress)
				for _, s in stale do
					table.insert(results, s)
				end
				client:request("POST", "/plugin/result", { results = results })
			end
		end
	end
end

local function heartbeatLoop(epoch: number)
	local lastManifest = 0
	while epoch == state.epoch and state.connected do
		local ok, code, body = hello()
		if epoch ~= state.epoch then
			return
		end
		if ok and type(body) == "table" then
			local rootsBefore = HttpService:JSONEncode(state.roots)
			applyStatus(body.status)
			if HttpService:JSONEncode(state.roots) ~= rootsBefore then
				watchRoots() -- mapping changed (project file edited): watch the new script roots
			end
			if body.needInventory then
				sendInventory(epoch)
			end
		elseif code == 401 then
			plugin:SetSetting("nexus_credentials", nil)
			client.session = nil
			client.token = nil
			disconnect("Pairing expired: requesting a new one…")
			task.delay(1, connect)
			return
		else
			setStatus("Desktop app not reachable", "retrying…")
		end
		-- flush debounced studio-side changes
		if not state.paused then
			for inst in pendingChange do
				pendingChange[inst] = nil
				if inst.Parent and Tree.SCRIPT_CLASSES[inst.ClassName] then
					local src = (inst :: any).Source
					if src ~= lastKnown[inst] then
						lastKnown[inst] = src
						client:request("POST", "/plugin/change", { item = { path = Tree.pathOf(inst), className = inst.ClassName, source = src } })
					end
				end
			end
			if inventoryDirty then
				inventoryDirty = false
				watchRoots()
				sendInventory(epoch)
			end
			if manifestDirty and os.clock() - lastManifest > 5 then
				manifestDirty = false
				lastManifest = os.clock()
				local okM, manifest = pcall(Tree.manifest)
				if okM then
					client:request("POST", "/plugin/manifest", { manifest = manifest })
				end
			end
		end
		task.wait(1)
	end
end

connect = function()
	if state.connecting or state.connected then
		return
	end
	state.epoch += 1
	local epoch = state.epoch
	state.connecting = true
	setStatus("Connecting", "localhost:" .. tostring(port))
	if not client.token then
		if not pair(epoch) then
			state.connecting = false
			refreshUi()
			return
		end
	end
	local ok, code, body = hello()
	if not ok and code == 401 then
		client.session = nil
		client.token = nil
		plugin:SetSetting("nexus_credentials", nil)
		if not pair(epoch) then
			state.connecting = false
			refreshUi()
			return
		end
		ok, code, body = hello()
	end
	if epoch ~= state.epoch then
		return
	end
	if not ok then
		state.connecting = false
		setStatus("Desktop app not reachable", "Start Rojo Nexus. (" .. tostring(code) .. " " .. tostring(if type(body) == "table" then body.error else body) .. ")")
		return
	end
	state.connecting = false
	state.connected = true
	plugin:SetSetting("nexus_autoconnect", true)
	applyStatus(body.status)
	watchRoots()
	sendInventory(epoch)
	task.spawn(heartbeatLoop, epoch)
	task.spawn(pollLoop, epoch)
end

local function check()
	if not state.connected then
		return
	end
	client:request("POST", "/plugin/command", { action = "check" })
	sendInventory(state.epoch)
end

if state.api then
	state.api.connect = connect
	state.api.disconnect = function()
		disconnect("Disconnected by user")
		plugin:SetSetting("nexus_autoconnect", false)
	end
	state.api.check = check
end

---------------------------------------------------------------- play mode: only report that a playtest runs
if isPlay then
	if client.token then
		task.spawn(function()
			local myEpoch = state.epoch
			while myEpoch == state.epoch do
				client:request("POST", "/plugin/hello", helloBody())
				task.wait(5)
			end
		end)
	end
else
	refreshUi()
	-- connect automatically unless the user pressed Disconnect last time; without stored
	-- credentials this starts a pairing request that the desktop app must approve.
	-- Keep trying: the desktop app may start after Studio, or restart (update, crash). Before,
	-- one failed attempt left the plugin on "Desktop app not reachable" until Connect was clicked.
	task.spawn(function()
		task.wait(3)
		while not pluginUnloaded do
			if plugin:GetSetting("nexus_autoconnect") ~= false and not state.connected and not state.connecting then
				local ok = client:request("GET", "/health")
				if pluginUnloaded then
					break
				end
				if ok then
					connect()
				elseif not state.connected and not state.connecting then
					setStatus("Desktop app not reachable", "Waiting for Rojo Nexus; connects by itself once it runs")
				end
			end
			task.wait(5)
		end
	end)
end

plugin.Unloading:Connect(function()
	pluginUnloaded = true
	state.epoch += 1 -- stops every loop and ignores late HTTP replies
	state.connected = false
	for _, c in connections do
		c:Disconnect()
	end
	for _, c in watchConns do
		c:Disconnect()
	end
	for inst, c in scriptConns do
		c:Disconnect()
		scriptConns[inst] = nil
	end
end)
