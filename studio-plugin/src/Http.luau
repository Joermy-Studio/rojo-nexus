--!strict
-- Loopback HTTP client for the Rojo Nexus desktop app (this PC only).
-- Uses the name "localhost": since 2026-12 Roblox Studio refuses the literal 127.0.0.1 with
-- "Request to private/reserved IP addresses is not allowed" (seen 2026-12-17).
local HttpService = game:GetService("HttpService")

local Http = {}
Http.__index = Http

export type Client = {
	baseUrl: string,
	session: string?,
	token: string?,
}

function Http.new(port: number)
	local self = setmetatable({}, Http)
	self.baseUrl = "http://localhost:" .. tostring(port)
	self.session = nil
	self.token = nil
	return self
end

-- Returns ok, statusCode, decodedBody | errorMessage
function Http:request(method: string, path: string, body: any?): (boolean, number, any)
	local headers = { ["Content-Type"] = "application/json" }
	if self.session and self.token then
		headers["X-Nexus-Session"] = self.session
		headers["X-Nexus-Token"] = self.token
	end
	local req = {
		Url = self.baseUrl .. path,
		Method = method,
		Headers = headers,
	}
	if body ~= nil then
		req.Body = HttpService:JSONEncode(body)
	end
	local ok, res = pcall(function()
		return HttpService:RequestAsync(req)
	end)
	if not ok then
		return false, 0, tostring(res)
	end
	local decoded = nil
	if res.Body and #res.Body > 0 then
		local okJson, value = pcall(function()
			return HttpService:JSONDecode(res.Body)
		end)
		if okJson then
			decoded = value
		end
	end
	return res.Success, res.StatusCode, decoded
end

return Http
